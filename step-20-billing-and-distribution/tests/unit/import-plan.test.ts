import { describe, expect, it } from "vitest";
import { orderProblems, retryDelaySeconds } from "../../src/import/consumer";
import { CsvError, parseCsv } from "../../src/import/csv";
import { planImport } from "../../src/import/plan";

// The parts of an import that need no database and no queue: reading the CSV,
// refusing a file that can't be used, packing orders into messages, and
// checking each line before the consumer touches Neon.

const HEADER = "order_ref,order_date,customer_email,product,quantity";

describe("parseCsv", () => {
  it("reads quotes, doubled quotes, commas and line breaks inside quotes, CRLF and a BOM", () => {
    const text = String.fromCharCode(0xfeff) + 'a,b\r\n"x, y","say ""hi"""\r\n"two\nlines",z\n\n';
    expect(parseCsv(text)).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
      ["two\nlines", "z"],
    ]);
  });

  it("refuses a quote that is never closed, or one in the middle of a field", () => {
    expect(() => parseCsv('a,"b\nc,d')).toThrow(CsvError);
    expect(() => parseCsv('a,b"c"')).toThrow(CsvError);
  });
});

describe("planImport", () => {
  it("accepts the columns in any order and case, and groups lines into orders by order_ref", () => {
    const csv = [
      "Quantity,PRODUCT,order_ref,customer_email,order_date",
      "2,Widget,A-1,buyer@x.test,2026-01-05",
      "1,Gadget,A-2,buyer@x.test,2026-01-06",
      "3,Gadget,A-1,buyer@x.test,2026-01-05",
    ].join("\n");
    const planned = planImport(csv);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan).toMatchObject({ rows: 3, orders: 2 });
    const [order] = planned.plan.batches[0]!;
    expect(order).toEqual({
      ref: "A-1",
      lines: [
        { row: 1, orderDate: "2026-01-05", customerEmail: "buyer@x.test", product: "Widget", quantity: "2" },
        { row: 3, orderDate: "2026-01-05", customerEmail: "buyer@x.test", product: "Gadget", quantity: "3" },
      ],
    });
  });

  it("refuses a wrong header, naming what is missing and unknown", () => {
    const planned = planImport("order_ref,date,customer_email,product,quantity\nA-1,2026-01-05,b@x.test,W,1");
    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    expect(planned.problem).toContain("missing order_date");
    expect(planned.problem).toContain('unknown "date"');
    expect(planned.problem).toContain("Nothing was imported");
  });

  it("refuses an empty file, a header alone, too many lines, and an order over 50 lines", () => {
    expect(planImport("").ok).toBe(false);
    expect(planImport(HEADER).ok).toBe(false);
    const many = [HEADER, ...Array.from({ length: 2001 }, (_, i) => `R-${i},2026-01-05,b@x.test,W,1`)].join("\n");
    expect(planImport(many)).toMatchObject({ ok: false, problem: expect.stringContaining("at most 2000") });
    const big = [HEADER, ...Array.from({ length: 51 }, (_, i) => `BIG,2026-01-05,b@x.test,P${i},1`)].join("\n");
    expect(planImport(big)).toMatchObject({ ok: false, problem: expect.stringContaining("Order BIG has 51 lines") });
  });

  it("packs whole orders into messages of at most 50 lines", () => {
    // 30 orders of 3 lines each: 16 orders (48 lines) fit in a message, so 2 messages.
    const lines = Array.from({ length: 30 }, (_, o) => [1, 2, 3].map((n) => `O-${o},2026-01-05,b@x.test,P${n},1`)).flat();
    const planned = planImport([HEADER, ...lines].join("\n"));
    if (!planned.ok) throw new Error(planned.problem);
    expect(planned.plan.batches.map((b) => b.reduce((sum, o) => sum + o.lines.length, 0))).toEqual([48, 42]);
    for (const batch of planned.plan.batches) for (const order of batch) expect(order.lines).toHaveLength(3);
  });

  it("passes a line with the wrong number of fields on, marked, for the consumer to report", () => {
    const planned = planImport(`${HEADER}\nA-1,2026-01-05,b@x.test,W`);
    if (!planned.ok) throw new Error(planned.problem);
    expect(planned.plan.batches[0]![0]!.lines[0]!.problem).toBe("has 4 fields but the header has 5");
  });
});

describe("orderProblems", () => {
  const line = (row: number, over: Partial<Record<"orderDate" | "customerEmail" | "product" | "quantity", string>> = {}) => ({
    row,
    orderDate: "2026-01-05",
    customerEmail: "buyer@x.test",
    product: `P${row}`,
    quantity: "1",
    ...over,
  });

  it("finds nothing wrong with a good order", () => {
    expect(orderProblems({ ref: "A-1", lines: [line(1), line(2)] })).toEqual([]);
  });

  it("names each bad line, and stops the rest of its order with a pointer to the first bad line", () => {
    const problems = orderProblems({ ref: "A-1", lines: [line(1), line(2, { quantity: "0" }), line(3, { orderDate: "2026-02-30" })] });
    expect(problems).toEqual([
      { row: 1, reason: "Not imported, because line 2 of the same order (A-1) was rejected." },
      { row: 2, reason: 'quantity "0" must be a whole number from 1 to 10,000.' },
      { row: 3, reason: 'order_date "2026-02-30" is not a date in YYYY-MM-DD form.' },
    ]);
  });

  it("refuses an empty order_ref, a bad email, a repeated product, and lines that disagree on the customer", () => {
    expect(orderProblems({ ref: "", lines: [line(1)] })[0]!.reason).toContain("order_ref is empty");
    expect(orderProblems({ ref: "A", lines: [line(1, { customerEmail: "not-an-email" })] })[0]!.reason).toContain("not an email");
    expect(orderProblems({ ref: "A", lines: [line(1, { product: "W" }), line(2, { product: "w" })] })[1]!.reason).toContain("Repeats product");
    expect(orderProblems({ ref: "A", lines: [line(1), line(2, { customerEmail: "other@x.test" })] })[1]!.reason).toContain(
      "different order_date or customer_email",
    );
  });
});

describe("retryDelaySeconds", () => {
  it("doubles from 30 seconds and stops at 10 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(retryDelaySeconds)).toEqual([30, 60, 120, 240, 480, 600, 600]);
  });
});
