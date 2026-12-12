import { z } from "zod";
import { ImportKind, MAX_FIELD_CHARS, ROWS_PER_MESSAGE } from "../schemas/imports";
import { TenantEnvelope } from "../tenant/names";

// The imports queue message: what the producer (start_import) sends and the
// consumer (src/import/consumer.ts) reads, checked by the same schema on both
// sides.

/** One CSV row: its line number and its raw fields by column name. The consumer validates them row by row. */
export const ImportRow = z.object({
  /** The CSV line number: 1 is the first line after the header. */
  row: z.number().int().positive(),
  fields: z.record(z.string().max(40), z.string().max(MAX_FIELD_CHARS)),
  /** Set by the producer when the line can't even be read (wrong number of fields). */
  problem: z.string().max(200).optional(),
});
export type ImportRow = z.infer<typeof ImportRow>;

/**
 * One queue message: up to ROWS_PER_MESSAGE rows of one import. Versioned, so
 * a message still waiting during a deploy can be recognised if the shape
 * changes later. It carries the tenant envelope (who asked, for which
 * company) and no role: the consumer re-checks the user's current role.
 */
export const ImportMessage = z.object({
  v: z.literal(1),
  envelope: TenantEnvelope,
  importId: z.uuid(),
  kind: ImportKind,
  batchNo: z.number().int().min(0),
  /** When the import was queued (ms): if the plan ended after this, the consumer stops (step 20). */
  startedAt: z.number().int().positive(),
  rows: z.array(ImportRow).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessage>;
