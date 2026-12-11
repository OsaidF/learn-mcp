import { z } from "zod";
import { LINES_PER_MESSAGE, MAX_FIELD_CHARS } from "../schemas/order-import";
import { TenantEnvelope } from "../tenant/names";

// The order-imports queue message: what the producer (bulk_import_orders)
// sends and the consumer (src/import/consumer.ts) reads, checked by the same
// schema on both sides.

// Fields are raw text from the CSV: the consumer validates them, row by row,
// and records each bad row with a reason instead of failing the import.
const Field = z.string().max(MAX_FIELD_CHARS);

export const ImportLine = z.object({
  /** The CSV line number: 1 is the first line after the header. */
  row: z.number().int().positive(),
  orderDate: Field,
  customerEmail: Field,
  product: Field,
  quantity: Field,
  /** The optional note column (step 16). Raw CSV text: data, never instructions. */
  note: Field.optional(),
  /** Set by the producer when the line can't even be read (wrong number of fields). */
  problem: z.string().max(200).optional(),
});
export type ImportLine = z.infer<typeof ImportLine>;

export const ImportOrder = z.object({
  /** The order's reference in the customer's old system (order_ref); may be empty, which the consumer rejects. */
  ref: Field,
  lines: z.array(ImportLine).min(1).max(LINES_PER_MESSAGE),
});
export type ImportOrder = z.infer<typeof ImportOrder>;

/**
 * One queue message: some whole orders of one import. Versioned, so a message
 * still waiting in the queue during a deploy can be recognised if the shape
 * changes later. It carries the tenant envelope (who asked, for which
 * company) and no role: the consumer re-checks the user's current role.
 */
export const ImportMessage = z.object({
  v: z.literal(1),
  envelope: TenantEnvelope,
  importId: z.uuid(),
  batchNo: z.number().int().min(0),
  /**
   * When the import was queued (ms), step 20. If the company's plan went down
   * after this (a cancellation), the consumer stops instead of finishing on a
   * plan the company no longer pays for. Optional, so a message queued by
   * older code is still read.
   */
  startedAt: z.number().int().positive().optional(),
  orders: z.array(ImportOrder).min(1),
});
export type ImportMessage = z.infer<typeof ImportMessage>;
