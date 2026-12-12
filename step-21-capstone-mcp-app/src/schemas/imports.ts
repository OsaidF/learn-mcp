import { z } from "zod";

// The shapes of a CSV import (the Queues extra) that the tools return, and its
// limits. Imports nothing but zod, like every file in src/schemas/ (the
// widgets' type-check includes them). The queue message's schema, which
// carries the tenant envelope, is in src/import/message.ts.

export const ImportKind = z.enum(["price_list", "stock_count"]);
export type ImportKind = z.infer<typeof ImportKind>;

/** The CSV header of each kind, in any order and any case: required columns, then optional ones. */
export const IMPORT_COLUMNS: Record<ImportKind, { required: readonly string[]; optional: readonly string[] }> = {
  price_list: { required: ["supplier", "sku", "unit_price"], optional: ["min_order_qty", "supplier_sku"] },
  stock_count: { required: ["sku", "counted"], optional: ["note"] },
};

/** Rows per queue message: a batch is written (and retried) as one transaction. */
export const ROWS_PER_MESSAGE = 100;
/** CSV lines (after the header) in one import, at most. */
export const MAX_IMPORT_ROWS = 5_000;
/** The CSV text a tool call may carry. It passes through the model's context, so it stays modest. */
export const MAX_CSV_CHARS = 300_000;
/** Characters in one CSV field, at most. Keeps every message far below the 128 KB queue limit. */
export const MAX_FIELD_CHARS = 200;

export const ImportStatusValue = z.enum(["queued", "running", "done", "done_with_errors", "refused", "failed"]);

export const ImportStarted = z.object({
  import_id: z.string().describe("Pass this to get_import_status to follow the import."),
  kind: ImportKind,
  rows: z.number().int().describe("CSV lines queued (after the header)."),
  batches: z.number().int().describe("Queue messages the rows were split into."),
  status: ImportStatusValue,
});
export type ImportStarted = z.infer<typeof ImportStarted>;

export const ImportReport = z.object({
  import_id: z.string(),
  kind: ImportKind,
  file_name: z.string().nullable(),
  status: ImportStatusValue,
  finished: z.boolean().describe("True once nothing more will change: done, done_with_errors, refused or failed."),
  reason: z.string().nullable().describe("Why the import was refused or failed, if it was."),
  rows_total: z.number().int(),
  rows_imported: z.number().int(),
  rows_failed: z.number().int(),
  batches_done: z.number().int(),
  batches_total: z.number().int(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
  failures: z
    .array(z.object({ row: z.number().int(), reason: z.string() }))
    .describe("The first failed rows, by line number (1 = first line after the header)."),
  failure_reasons: z
    .array(z.object({ reason: z.string(), rows: z.number().int() }))
    .describe("How many rows failed for each reason, most common first, when there are more failures than listed."),
});
export type ImportReport = z.infer<typeof ImportReport>;

export const ImportStatusOutput = z.object({
  imports: z.array(ImportReport).describe("The import asked for, or the caller's latest imports, newest first."),
});
export type ImportStatusOutput = z.infer<typeof ImportStatusOutput>;
