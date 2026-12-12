import { IMPORT_COLUMNS, type ImportKind, MAX_FIELD_CHARS, MAX_IMPORT_ROWS, ROWS_PER_MESSAGE } from "../schemas/imports";
import { CsvError, parseCsv } from "./csv";
import type { ImportRow } from "./message";

// The producer's side of an import, with no database and no queue: read the
// CSV, check what makes the whole file unusable (header, size), and pack the
// rows into messages. Rows that are merely wrong (an unknown SKU, a negative
// count) are NOT checked here: the consumer records each one with its reason,
// so one bad row never blocks the others.

export type ImportPlan = { rows: number; batches: ImportRow[][] };

/** Returns the plan, or a problem that makes the whole CSV unusable (with the fix in it). */
export function planImport(kind: ImportKind, csv: string): { ok: true; plan: ImportPlan } | { ok: false; problem: string } {
  let table: string[][];
  try {
    table = parseCsv(csv);
  } catch (error) {
    if (error instanceof CsvError) return { ok: false, problem: `The CSV can't be read: ${error.message} Nothing was imported.` };
    throw error;
  }
  const { required, optional } = IMPORT_COLUMNS[kind];
  const expected = `${required.join(",")}${optional.length > 0 ? `, and optionally ${optional.join(",")}` : ""}`;

  const [header, ...body] = table;
  if (!header) return { ok: false, problem: `The CSV is empty. Send a header line (${expected}) and at least one row. Nothing was imported.` };

  const names = header.map((h) => h.trim().toLowerCase());
  const known = [...required, ...optional];
  const missing = required.filter((c) => !names.includes(c));
  const extra = names.filter((n) => !known.includes(n));
  const repeated = names.filter((n, i) => names.indexOf(n) !== i);
  if (missing.length > 0 || extra.length > 0 || repeated.length > 0) {
    const parts = [
      missing.length > 0 ? `missing ${missing.join(", ")}` : "",
      // Header names are shown only when they are short plain words, so a header can't carry a message.
      extra.length > 0 ? `unknown ${extra.map((e) => (/^[a-z0-9_ ]{1,30}$/.test(e) ? `"${e}"` : "(a column with an unusual name)")).join(", ")}` : "",
      repeated.length > 0 ? `repeated ${[...new Set(repeated)].join(", ")}` : "",
    ].filter(Boolean);
    return {
      ok: false,
      problem: `The CSV header is wrong for a ${kind} import (${parts.join("; ")}). The first line must name, in any order: ${expected}. Nothing was imported.`,
    };
  }
  if (body.length === 0) return { ok: false, problem: "The CSV has a header but no rows. Nothing was imported." };
  if (body.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      problem: `The CSV has ${body.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Split the file into parts of up to ${MAX_IMPORT_ROWS} rows and import them one by one. Nothing was imported.`,
    };
  }

  const rows: ImportRow[] = [];
  for (const [index, cells] of body.entries()) {
    const row = index + 1;
    if (cells.some((c) => c.length > MAX_FIELD_CHARS)) {
      return {
        ok: false,
        problem: `Row ${row} has a field longer than ${MAX_FIELD_CHARS} characters. Check that row (often a missing closing quote) and send the CSV again. Nothing was imported.`,
      };
    }
    const fields: Record<string, string> = {};
    names.forEach((name, i) => {
      fields[name] = (cells[i] ?? "").trim();
    });
    rows.push({
      row,
      fields,
      ...(cells.length !== header.length ? { problem: `has ${cells.length} fields but the header has ${header.length}` } : {}),
    });
  }

  // The same product (and supplier) twice in one file: which row should win
  // would depend on the order the queue delivers them in, so the later row is
  // rejected with a pointer to the first.
  const firstRow = new Map<string, number>();
  for (const r of rows) {
    const sku = (r.fields.sku ?? "").toUpperCase();
    if (r.problem || sku === "") continue;
    const key = kind === "price_list" ? `${(r.fields.supplier ?? "").toLowerCase()}|${sku}` : sku;
    const earlier = firstRow.get(key);
    if (earlier === undefined) firstRow.set(key, r.row);
    else r.problem = `repeats row ${earlier} (the same ${kind === "price_list" ? "supplier and SKU" : "SKU"}); put it on one row`;
  }

  const batches: ImportRow[][] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) batches.push(rows.slice(i, i + ROWS_PER_MESSAGE));
  return { ok: true, plan: { rows: rows.length, batches } };
}
