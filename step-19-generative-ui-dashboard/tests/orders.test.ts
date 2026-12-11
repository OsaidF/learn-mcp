import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asOwner, hasDatabase } from "./db";
import { callTool, type ToolResult } from "./mcp";
import { type Connection, connect } from "./oauth";

// list_orders and get_sales_summary against a small company whose every
// number is known: 26 orders, worked out below in plain TypeScript, so each
// expected value comes from the same data the database holds.
// Two of the orders share a date (to test the tie-break), and one customer
// and one product have % and _ in their names (to test that filters match
// them literally). Dave's company has no orders and must see none of Carol's.

const PRICES: Record<string, number> = { Widget: 10, Gadget: 25, Bolt_M8: 2, "Nut Driver": 15 };
const CUSTOMERS = [
  { name: "Harbor Lane Café", email: "buyer@harborlane.test" },
  { name: "Northwind Deli", email: "orders@northwind.test" },
  { name: "100% Juice Bar", email: "hello@juicebar.test" },
];

type Line = { product: string; quantity: number };
type SeedOrder = { number: string; date: string; customer: string; lines: Line[] };

const ORDERS: SeedOrder[] = Array.from({ length: 26 }, (_, index) => {
  const i = index + 1;
  // SO-26 shares SO-25's date, so only the order id can tell them apart.
  const day = new Date(Date.UTC(2026, 0, 1 + 3 * Math.min(i, 25)));
  const lines: Line[] = [{ product: "Widget", quantity: (i % 3) + 1 }];
  if (i % 2 === 0) lines.push({ product: "Gadget", quantity: 1 });
  if (i % 7 === 0) lines.push({ product: "Bolt_M8", quantity: 4 });
  if (i === 10) lines.push({ product: "Nut Driver", quantity: 1 });
  const customer = i % 5 === 0 ? CUSTOMERS[2]! : i % 2 === 1 ? CUSTOMERS[0]! : CUSTOMERS[1]!;
  return { number: `SO-${i}`, date: day.toISOString().slice(0, 10), customer: customer.name, lines };
});

const total = (order: SeedOrder) => order.lines.reduce((sum, l) => sum + l.quantity * PRICES[l.product]!, 0);
// Newest first; on the same date, the order inserted later (higher id) first.
const NEWEST_FIRST = [...ORDERS].reverse().map((o) => o.number);

let carol: Connection;
let dave: Connection;

beforeAll(async () => {
  [carol, dave] = await Promise.all([connect(), connect()]);
  if (hasDatabase) await seed(carol.orgId);
});

afterAll(async () => {
  if (hasDatabase) {
    await asOwner(
      ["order_items", "orders", "products", "customers", "categories"].map((table) => ({
        text: `delete from ${table} where org_id = any($1::text[])`,
        params: [[carol.orgId, dave.orgId]],
      })),
    );
  }
});

type Order = { order_number: string; order_date: string; customer: string; items: string; units: number; total: number };
type Page = { orders: Order[]; matching: number | null; next_cursor: string | null };

async function page(who: Connection, args: Record<string, unknown>): Promise<Page> {
  const result = await callTool(who.accessToken, "list_orders", args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent as unknown as Page;
}

async function everyPage(who: Connection, filters: Record<string, unknown>, limit: number): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  do {
    const next = await page(who, { ...filters, limit, ...(cursor ? { cursor } : {}) });
    pages.push(next);
    cursor = next.next_cursor ?? undefined;
  } while (cursor && pages.length < 20);
  return pages;
}

describe.skipIf(!hasDatabase)("list_orders", () => {
  it("pages through every order once, newest first, with no gaps or repeats", async () => {
    const pages = await everyPage(carol, {}, 10);
    expect(pages.map((p) => p.orders.length)).toEqual([10, 10, 6]);
    expect(pages.flatMap((p) => p.orders.map((o) => o.order_number))).toEqual(NEWEST_FIRST);
    // The count comes with the first page only, and the last page has no cursor.
    expect(pages.map((p) => p.matching)).toEqual([26, null, null]);
    expect(pages.at(-1)?.next_cursor).toBeNull();
  });

  it("shows what each order contains and what was paid", async () => {
    const { orders } = await page(carol, { limit: 50 });
    const so14 = orders.find((o) => o.order_number === "SO-14");
    expect(so14).toEqual({
      order_number: "SO-14",
      order_date: "2026-02-12",
      customer: "Northwind Deli",
      items: "4 × Bolt_M8, 1 × Gadget, 3 × Widget",
      units: 8,
      total: 63,
      note: null,
    });
  });

  it("filters by customer name (any case) or exact email", async () => {
    const harbor = ORDERS.filter((o) => o.customer === "Harbor Lane Café").map((o) => o.number);
    const byName = await everyPage(carol, { customer: "harbor lane" }, 50);
    expect(byName[0]?.matching).toBe(harbor.length);
    expect(byName.flatMap((p) => p.orders.map((o) => o.order_number)).sort()).toEqual(harbor.sort());

    const byEmail = await page(carol, { customer: "ORDERS@northwind.test" });
    expect(byEmail.matching).toBe(ORDERS.filter((o) => o.customer === "Northwind Deli").length);
  });

  it("matches % and _ in a filter literally", async () => {
    // Unescaped, "100%" would match any name containing "100", and "t_" would
    // also match "Nut Driver" (t followed by any one character).
    const juice = await page(carol, { customer: "100%", limit: 50 });
    expect(new Set(juice.orders.map((o) => o.customer))).toEqual(new Set(["100% Juice Bar"]));

    const bolts = await page(carol, { product: "t_", limit: 50 });
    const withBolts = ORDERS.filter((o) => o.lines.some((l) => l.product === "Bolt_M8")).map((o) => o.number);
    expect(bolts.orders.map((o) => o.order_number).sort()).toEqual(withBolts.sort());
  });

  it("filters by period, both days included", async () => {
    const inFebruary = ORDERS.filter((o) => o.date >= "2026-02-01" && o.date <= "2026-02-28").map((o) => o.number);
    const result = await page(carol, { start_date: "2026-02-01", end_date: "2026-02-28", limit: 50 });
    expect(result.matching).toBe(inFebruary.length);
    expect(result.orders.map((o) => o.order_number).sort()).toEqual(inFebruary.sort());
  });

  it("refuses a cursor from a list with other filters, or one it never gave out", async () => {
    const first = await page(carol, { limit: 5 });
    const other = await callTool(carol.accessToken, "list_orders", { customer: "harbor", cursor: first.next_cursor });
    expect(other.isError).toBe(true);
    expect(other.content[0]?.text).toContain("different filters");

    const forged = await callTool(carol.accessToken, "list_orders", { cursor: "not-a-cursor" });
    expect(forged.isError).toBe(true);
    expect(forged.content[0]?.text).toContain("isn't one list_orders gave out");
  });

  it("shows another company nothing, even with this company's cursor", async () => {
    const first = await page(carol, { limit: 5 });
    const daves = await page(dave, {});
    expect(daves).toEqual({ orders: [], matching: 0, next_cursor: null });
    const withCarolsCursor = await page(dave, { limit: 5, cursor: first.next_cursor });
    expect(withCarolsCursor.orders).toEqual([]);
  });
});

type Summary = {
  totals: { orders: number; units: number; revenue: number; first_order: string | null; last_order: string | null };
  rows: Record<string, string | number>[];
  not_shown: { groups: number; revenue: number };
};

async function summary(who: Connection, args: Record<string, unknown>): Promise<Summary & { result: ToolResult }> {
  const result = await callTool(who.accessToken, "get_sales_summary", args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return { ...(result.structuredContent as unknown as Summary), result };
}

const revenueOf = (rows: Record<string, string | number>[]) => rows.reduce((sum, row) => sum + Number(row.revenue), 0);
const ALL_REVENUE = ORDERS.reduce((sum, o) => sum + total(o), 0);

describe.skipIf(!hasDatabase)("get_sales_summary", () => {
  it("totals the whole period", async () => {
    const { totals } = await summary(carol, { group_by: "month" });
    expect(totals).toEqual({
      orders: 26,
      units: ORDERS.reduce((sum, o) => sum + o.lines.reduce((s, l) => s + l.quantity, 0), 0),
      revenue: ALL_REVENUE,
      first_order: ORDERS[0]!.date,
      last_order: ORDERS.at(-1)!.date,
    });
  });

  it("by month: every month, oldest first, adding up to the totals", async () => {
    const { rows, totals, not_shown } = await summary(carol, { group_by: "month" });
    const months = [...new Set(ORDERS.map((o) => o.date.slice(0, 7)))];
    expect(rows.map((r) => r.month)).toEqual(months);
    expect(revenueOf(rows)).toBeCloseTo(totals.revenue, 2);
    expect(not_shown).toEqual({ groups: 0, revenue: 0 });
  });

  it("by product: the top ones, with the rest summed up in not_shown", async () => {
    const { rows, totals, not_shown } = await summary(carol, { group_by: "product", limit: 2 });
    expect(rows.map((r) => r.product)).toEqual(["Widget", "Gadget"]);
    expect(not_shown.groups).toBe(2);
    expect(revenueOf(rows) + not_shown.revenue).toBeCloseTo(totals.revenue, 2);
  });

  it("by customer, for a period", async () => {
    const march = ORDERS.filter((o) => o.date.startsWith("2026-03"));
    const { rows, totals } = await summary(carol, { group_by: "customer", start_date: "2026-03-01", end_date: "2026-03-31" });
    expect(totals.orders).toBe(march.length);
    expect(new Set(rows.map((r) => r.customer))).toEqual(new Set(march.map((o) => o.customer)));
    expect(rows.map((r) => Number(r.revenue))).toEqual([...rows.map((r) => Number(r.revenue))].sort((a, b) => b - a));
  });

  it("shows another company nothing", async () => {
    const { totals, rows, result } = await summary(dave, { group_by: "product" });
    expect(totals.orders).toBe(0);
    expect(rows).toEqual([]);
    expect(result.content[0]?.text).toContain("No sales recorded");
  });
});

/** Carol's company: the categories, customers, products, orders and lines above, in one transaction. */
async function seed(org: string): Promise<void> {
  const lines = ORDERS.flatMap((o) => o.lines.map((l) => ({ number: o.number, product: l.product, quantity: l.quantity })));
  await asOwner([
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [org] },
    {
      text: `insert into customers (org_id, name, email, city)
             select $1, name, email, 'Karachi' from json_to_recordset($2::json) as c (name text, email text)`,
      params: [org, JSON.stringify(CUSTOMERS)],
    },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, c.category_id, p.key, p.value::numeric
               from categories c, json_each_text($2::json) as p
              where c.org_id = $1`,
      params: [org, JSON.stringify(PRICES)],
    },
    {
      // Inserted oldest first, so a later order always gets a higher id.
      text: `insert into orders (org_id, order_number, customer_id, order_date)
             select $1, o.number, cu.customer_id, o.date::date
               from json_to_recordset($2::json) as o (n int, number text, date text, customer text)
               join customers cu on cu.org_id = $1 and cu.name = o.customer
              order by o.n`,
      params: [org, JSON.stringify(ORDERS.map(({ number, date, customer }, n) => ({ n, number, date, customer })))],
    },
    {
      text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select $1, o.order_id, p.product_id, l.quantity, p.catalog_price
               from json_to_recordset($2::json) as l (number text, product text, quantity int)
               join orders o   on o.org_id = $1 and o.order_number = l.number
               join products p on p.org_id = $1 and p.name = l.product`,
      params: [org, JSON.stringify(lines)],
    },
  ]);
}

describe.skipIf(!hasDatabase)("open_order_form", () => {
  type Form = {
    customers: { name: string; email: string }[];
    products: { name: string; catalog_price: number }[];
    more_customers: boolean;
    more_products: boolean;
    prefill: Record<string, unknown>;
  };

  it("lists the company's customers and products, alphabetical, with today's prices", async () => {
    const result = await callTool(carol.accessToken, "open_order_form", {});
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const form = result.structuredContent as unknown as Form;
    expect(form.customers).toEqual(
      [...CUSTOMERS].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())).map(({ name, email }) => ({ name, email })),
    );
    expect(form.products).toEqual(
      Object.entries(PRICES)
        .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
        .map(([name, catalog_price]) => ({ name, catalog_price })),
    );
    expect(form.more_customers).toBe(false);
    expect(form.more_products).toBe(false);
    expect(form.prefill).toEqual({});
  });

  it("passes the model's prefill through for the user to check, and saves nothing", async () => {
    const prefill = { customer: "harbor lane café", items: [{ product: "Widget", quantity: 3 }], order_date: "2026-03-01" };
    const before = await page(carol, { limit: 1 });
    const result = await callTool(carol.accessToken, "open_order_form", { prefill });
    expect((result.structuredContent as unknown as Form).prefill).toEqual(prefill);
    const after = await page(carol, { limit: 1 });
    expect(after.matching).toBe(before.matching);
  });

  it("shows another company nothing", async () => {
    const form = (await callTool(dave.accessToken, "open_order_form", {})).structuredContent as unknown as Form;
    expect(form.customers).toEqual([]);
    expect(form.products).toEqual([]);
  });
});
