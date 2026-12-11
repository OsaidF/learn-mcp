import { IMPORT_COLUMNS, LINES_PER_MESSAGE, MAX_FIELD_CHARS, MAX_IMPORT_ROWS, OPTIONAL_IMPORT_COLUMNS } from "../schemas/order-import";
import type { ImportLine, ImportOrder } from "./message";
import { CsvError, parseCsv } from "./csv";

// The producer's side of an import, with no database and no queue: read the
// CSV, check what makes the whole file unusable (header, size), group the
// lines into orders, and pack whole orders into messages. Rows that are merely
// wrong (a bad date, an unknown product) are NOT checked here: the consumer
// records each one with its reason, so one bad row never blocks the others.

export type ImportPlan = {
  rows: number;
  orders: number;
  /** Each entry is one message's orders, in CSV order. */
  batches: ImportOrder[][];
};

/** Returns the plan, or a problem that makes the whole CSV unusable (with the fix in it). */
export function planImport(csv: string): { ok: true; plan: ImportPlan } | { ok: false; problem: string } {
  let table: string[][];
  try {
    table = parseCsv(csv);
  } catch (error) {
    if (error instanceof CsvError) return { ok: false, problem: `The CSV can't be read: ${error.message} Nothing was imported.` };
    throw error;
  }

  const [header, ...body] = table;
  if (!header) return { ok: false, problem: "The CSV is empty. Send a header line and at least one order line. Nothing was imported." };

  // The header: exactly the five columns, plus optionally note, in any order and any case.
  const names = header.map((h) => h.trim().toLowerCase());
  const missing = IMPORT_COLUMNS.filter((c) => !names.includes(c));
  const known: readonly string[] = [...IMPORT_COLUMNS, ...OPTIONAL_IMPORT_COLUMNS];
  const extra = names.filter((n) => !known.includes(n));
  const repeated = names.filter((n, i) => names.indexOf(n) !== i);
  if (missing.length > 0 || extra.length > 0 || repeated.length > 0) {
    const parts = [
      missing.length > 0 ? `missing ${missing.join(", ")}` : "",
      extra.length > 0 ? `unknown ${extra.map((e) => `"${e}"`).join(", ")}` : "",
      repeated.length > 0 ? `repeated ${[...new Set(repeated)].join(", ")}` : "",
    ].filter(Boolean);
    return {
      ok: false,
      problem:
        `The CSV header is wrong (${parts.join("; ")}). The first line must name exactly these columns, in any order: ` +
        `${IMPORT_COLUMNS.join(",")}, and optionally ${OPTIONAL_IMPORT_COLUMNS.join(",")}. One line per order line; lines with the same order_ref form one order. Nothing was imported.`,
    };
  }

  if (body.length === 0) return { ok: false, problem: "The CSV has a header but no order lines. Nothing was imported." };
  if (body.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      problem: `The CSV has ${body.length} lines after the header; one import takes at most ${MAX_IMPORT_ROWS}. Split the file into parts of up to ${MAX_IMPORT_ROWS} lines (keeping each order's lines together) and import them one by one. Nothing was imported.`,
    };
  }

  const at = Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, names.indexOf(c)])) as Record<(typeof IMPORT_COLUMNS)[number], number>;
  const noteAt = names.indexOf("note");

  // Group lines into orders by order_ref, in the order each ref first appears.
  // A line with an empty ref becomes an order of its own, which the consumer rejects with a reason.
  const orders: ImportOrder[] = [];
  const byRef = new Map<string, ImportOrder>();
  for (const [index, fields] of body.entries()) {
    const row = index + 1;
    const tooLong = fields.findIndex((f) => f.length > MAX_FIELD_CHARS);
    if (tooLong >= 0) {
      return {
        ok: false,
        problem: `Line ${row} after the header has a field longer than ${MAX_FIELD_CHARS} characters. Check that line (often a missing closing quote) and send the CSV again. Nothing was imported.`,
      };
    }
    const get = (column: (typeof IMPORT_COLUMNS)[number]) => (fields[at[column]] ?? "").trim();
    // The note is raw text from the file: the consumer checks it like every other field.
    const note = noteAt >= 0 ? (fields[noteAt] ?? "").trim() : "";
    const line: ImportLine = {
      row,
      orderDate: get("order_date"),
      customerEmail: get("customer_email"),
      product: get("product"),
      quantity: get("quantity"),
      ...(note !== "" ? { note } : {}),
      ...(fields.length !== header.length
        ? { problem: `has ${fields.length} fields but the header has ${header.length}` }
        : {}),
    };
    const ref = get("order_ref");
    const existing = ref === "" ? undefined : byRef.get(ref);
    if (existing) {
      existing.lines.push(line);
    } else {
      const order = { ref, lines: [line] };
      orders.push(order);
      if (ref !== "") byRef.set(ref, order);
    }
  }

  const tooBig = orders.find((o) => o.lines.length > LINES_PER_MESSAGE);
  if (tooBig) {
    return {
      ok: false,
      problem: `Order ${tooBig.ref} has ${tooBig.lines.length} lines; an imported order may have at most ${LINES_PER_MESSAGE}. Split it into several orders (different order_ref values). Nothing was imported.`,
    };
  }

  // Pack whole orders into messages of at most LINES_PER_MESSAGE lines, so an
  // order is always written in one transaction by one consumer call.
  const batches: ImportOrder[][] = [];
  let current: ImportOrder[] = [];
  let lines = 0;
  for (const order of orders) {
    if (lines + order.lines.length > LINES_PER_MESSAGE) {
      batches.push(current);
      current = [];
      lines = 0;
    }
    current.push(order);
    lines += order.lines.length;
  }
  if (current.length > 0) batches.push(current);

  return { ok: true, plan: { rows: body.length, orders: orders.length, batches } };
}
