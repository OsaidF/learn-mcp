import { z } from "zod";

// The shapes of a bulk order import that the tools return, and its limits.
// Imports nothing but zod, like every file in src/schemas/ (the widgets'
// type-check includes them). The queue message's schema, which carries the
// tenant envelope, is in src/import/message.ts.

/** The CSV header, in any order and any case. One row per order line; rows sharing an order_ref are one order. */
export const IMPORT_COLUMNS = ["order_ref", "order_date", "customer_email", "product", "quantity"] as const;
/** Columns a CSV may add. note: the order's note, taken from its first line (step 16). */
export const OPTIONAL_IMPORT_COLUMNS = ["note"] as const;

/** How many lines one message carries at most. Whole orders only, so an order has at most this many lines. */
export const LINES_PER_MESSAGE = 50;
/** CSV lines (after the header) in one import, at most. */
export const MAX_IMPORT_ROWS = 2_000;
/** The CSV text a tool call may carry. It passes through the model's context, so it stays small. */
export const MAX_CSV_CHARS = 200_000;
/** Characters in one CSV field, at most. Keeps every message far below the 128 KB queue limit. */
export const MAX_FIELD_CHARS = 300;

export const ImportStatusValue = z.enum(["queued", "running", "done", "done_with_errors", "refused", "failed"]);

export const ImportStarted = z.object({
  import_id: z.string().describe("Pass this to get_import_status to follow the import."),
  rows: z.number().int().describe("CSV lines queued (after the header)."),
  orders: z.number().int().describe("Distinct orders (order_ref values) among them."),
  batches: z.number().int().describe("Queue messages the rows were split into."),
  status: ImportStatusValue,
});
export type ImportStarted = z.infer<typeof ImportStarted>;

export const ImportReport = z.object({
  import_id: z.string(),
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
