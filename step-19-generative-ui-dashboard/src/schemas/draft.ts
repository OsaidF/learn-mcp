import { z } from "zod";
import { CreatedOrder, OrderLine } from "./order-form";

// The draft order kept in each user's UserState object (src/state/user-state.ts),
// and the shapes of the draft tools (src/tools/draft-order.ts).

/** An order has at most 50 lines (create_order's limit), so a draft does too. */
export const DRAFT_MAX_LINES = 50;

/** One change to the draft: the quantity a product should have from now on. */
export const DraftChange = z.object({
  product: OrderLine.shape.product,
  quantity: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .describe("The quantity this product should have in the draft: 1 to 10,000 whole units, or 0 to remove it."),
});
export type DraftChange = z.infer<typeof DraftChange>;

/** The draft as the model sees it. */
export const Draft = z.object({
  customer: z.string().nullable().describe("The customer's name or email as given, or null if not set yet."),
  order_date: z
    .string()
    .nullable()
    .describe("The day of the sale, YYYY-MM-DD, or null for the day the draft is submitted (UTC)."),
  lines: z.array(OrderLine).describe("One line per product, in the order they were first added."),
  updated_at: z.string().nullable().describe("When the draft last changed (ISO 8601, UTC); null when there is no draft."),
});
export type Draft = z.infer<typeof Draft>;

/** The draft plus its version, which only the server uses (to spot a draft that changed under it). */
export type StoredDraft = Draft & { version: number };

/** What submit_draft returns: the saved order, and whether the draft was emptied. */
export const SubmittedDraft = CreatedOrder.extend({
  draft_cleared: z
    .boolean()
    .describe("True if the draft was emptied. False means it changed while saving and was kept: check it with view_draft."),
});
export type SubmittedDraft = z.infer<typeof SubmittedDraft>;
