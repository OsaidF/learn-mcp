import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGETS } from "../widgets/resources";
import { z } from "zod";
import { plainLine } from "../schemas/plain-text";
import { describeForLog } from "../log";
import { Draft, DraftChange, DRAFT_MAX_LINES, type StoredDraft, SubmittedDraft } from "../schemas/draft";
import { userState } from "../state/user-state-stub";
import { getTenant } from "../tenant/context";
import { toolError, withStorageErrors } from "./errors";
import { createdOrderText, orderDateProblem, orderInputProblem, repeatedProducts, saveOrder } from "./save-order";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { markdownTable } from "./table";
import { log } from "../observability/log";

// The draft order tools: build an order over several messages, then save it.
//
// The draft lives in the user's own UserState Durable Object, reached only
// through userState(tenant) (src/state/user-state-stub.ts), so it is named by
// the verified company and user, never by anything the model passes. It is
// the same draft in every conversation and in every client the user connects
// (Claude, ChatGPT), until it is submitted or cleared.
//
// Nothing here writes to Neon except submit_draft, through the same checks and
// save path as create_order (src/tools/save-order.ts).

/** The draft as the model sees it: StoredDraft without its internal version. */
function visible(draft: StoredDraft | null): Draft {
  if (!draft) return { customer: null, order_date: null, lines: [], updated_at: null };
  return Draft.parse(draft); // parse drops the version
}

function draftText(draft: Draft): string {
  if (draft.updated_at === null) return "There is no draft order. Start one with add_to_draft.";
  const customer = draft.customer ?? "(no customer yet)";
  const date = draft.order_date ?? "the day it is submitted";
  const lines =
    draft.lines.length > 0 ? markdownTable(["product", "quantity"], draft.lines) : "No products yet.";
  return `Draft order for ${customer}, dated ${date}:\n${lines}\n\nNot saved yet: submit_draft saves it as an order.`;
}

export function registerDraftOrderTools(server: McpServer): void {
  // --------------------------------------------------------------- add_to_draft
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Builds an order step by step in the user's own draft, which is kept between messages and conversations " +
        "until it is submitted or cleared. Use it when the user puts an order together over several messages, or " +
        "asks to start, keep or change a draft ('start an order for Harbor Lane Café', 'add 10 espresso beans', " +
        "'make that 5', 'drop the filters'). Each item SETS that product's quantity in the draft and 0 removes it, " +
        "so to add 5 more to a product that has 10, pass 15. customer and order_date replace what the draft had; " +
        "leave them out to keep it. Nothing is saved as an order until submit_draft. Names are checked when the " +
        "draft is submitted, so use exact names (find_products, list_orders and the order form show them). " +
        "Returns the whole draft.",
      inputSchema: z.object({
        customer: plainLine(2, 200)
          .optional()
          .describe("The customer's exact name (any case) or email, e.g. 'Harbor Lane Café'. Leave out to keep the draft's."),
        items: z
          .array(DraftChange)
          .max(DRAFT_MAX_LINES)
          .default([])
          .describe("Products to set: each product once, with the quantity it should have (0 removes it). May be empty when only setting the customer or date."),
        order_date: z.iso
          .date()
          .optional()
          .describe("The day of the sale, YYYY-MM-DD. Leave out to keep the draft's (no date means the day it is submitted, UTC)."),
      }),
      outputSchema: Draft,
      // Writes only the user's own draft (not an order). Not destructive: it
      // sets values and removes only lines the caller names with quantity 0.
      // Idempotent: each item SETS a quantity, so the same call twice leaves
      // the same draft. Closed world: it touches only this server's storage.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer, items, order_date }, ctx) => {
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("add_to_draft", ctx);
      if (limited) return limited;
      // Checks that need no storage: fail fast, with the fix in the message.
      if (!customer && !order_date && items.length === 0) {
        return toolError("Nothing to change: pass a customer, an order_date or at least one item. The draft is unchanged.");
      }
      const repeated = repeatedProducts(items);
      if (repeated.length > 0) {
        return toolError(
          `${repeated.map((p) => `"${p}"`).join(", ")} appears more than once. List each product once, with the quantity it should have in total. The draft is unchanged.`,
        );
      }
      const dateProblem = orderDateProblem(order_date);
      if (dateProblem) return toolError(dateProblem.replace("Nothing was saved.", "The draft is unchanged."));

      return withStorageErrors("add_to_draft", "The draft is unchanged; try again in a moment.", async () => {
        const result = await userState(getTenant(ctx)).addToDraft({ customer, orderDate: order_date, items }, Date.now());
        if (!result.ok) return toolError(result.problem);
        const draft = visible(result.draft);
        return { content: [{ type: "text" as const, text: draftText(draft) }], structuredContent: draft };
      });
    },
  );

  // ----------------------------------------------------------------- view_draft
  // Linked to the draft order widget (step 19). Its buttons only ask in the
  // chat; submit_draft still asks the user to confirm before saving.
  registerAppTool(
    server,
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Shows the user's draft order: customer, date, and products with quantities. Use it when the user asks " +
        "what is in their order so far, and before submit_draft to confirm the draft with them. Saves nothing. In apps " +
        "with widgets, the draft shows as a card the user can check, with buttons that ask you to submit or discard it.",
      inputSchema: z.object({}),
      outputSchema: Draft,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.draftOrder.uri } },
    },
    async (_args, ctx) =>
      withStorageErrors("view_draft", "Try again in a moment.", async () => {
        const draft = visible(await userState(getTenant(ctx)).getDraft());
        return { content: [{ type: "text" as const, text: draftText(draft) }], structuredContent: draft };
      }),
  );

  // ---------------------------------------------------------------- clear_draft
  server.registerTool(
    "clear_draft",
    {
      title: "Discard the draft order",
      description:
        "Throws away the user's whole draft order: customer, date and every product. It can't be undone, so call " +
        "it only when the user asks to discard the draft or start over. To remove one product, call add_to_draft " +
        "with its quantity set to 0 instead. Saved orders are never touched. It first asks the user to confirm by typing " +
        "CLEAR (a form, or a second call with confirmation_token).",
      inputSchema: z.object({ ...ConfirmationFields }),
      outputSchema: z.object({ cleared: z.boolean().describe("True if a draft was thrown away; false if there was none.") }),
      // Destructive: the draft is gone for good. Idempotent: clearing twice
      // leaves the same (empty) result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("clear_draft", ctx);
      if (limited) return limited;
      return withStorageErrors("clear_draft", "The draft is unchanged; try again in a moment.", async () => {
        // Nothing to lose, nothing to ask: say so without a confirmation.
        const draft = await userState(getTenant(ctx)).getDraft();
        if (!draft) return { content: [{ type: "text" as const, text: "There was no draft order to discard." }], structuredContent: { cleared: false } };
        const lines = draft.lines.length;
        const gate = await confirmBeforeActing(ctx, {
          tool: "clear_draft",
          args: input,
          summary: `This will throw away the draft order${draft.customer ? ` for ${draft.customer}` : ""}, with its ${lines} product line${lines === 1 ? "" : "s"}. Saved orders are not touched.`,
          word: "CLEAR",
        });
        if (gate) return gate;
        const result = await userState(getTenant(ctx)).clearDraft(Date.now());
        if (!result.ok) return toolError(result.problem);
        const text = result.cleared ? "The draft order was discarded." : "There was no draft order to discard.";
        return { content: [{ type: "text" as const, text }], structuredContent: { cleared: result.cleared } };
      });
    },
  );

  // --------------------------------------------------------------- submit_draft
  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Saves the user's draft as a real order, numbered SO-..., at today's catalog prices, then empties the " +
        "draft. Confirm the draft with the user first (view_draft shows it). The draft needs a customer and at " +
        "least one product. If a name is wrong, nothing is saved and the draft stays as it was, so fix it with " +
        "add_to_draft and submit again. Call it once per order: after a success the draft is empty and the order " +
        "already exists, so never follow it with create_order.",
      inputSchema: z.object({}),
      outputSchema: SubmittedDraft,
      // Writes a new order. Not destructive: emptying the draft is the point
      // of submitting, and the order now holds everything it had. Not
      // idempotent: each successful call saves a new order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("submit_draft", ctx);
      if (limited) return limited;
      return withStorageErrors("submit_draft", "Nothing was saved and the draft is unchanged; try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const state = userState(tenant);

        // 1. Check the draft as it is now. Nothing is held yet.
        const draft = await state.getDraft();
        if (!draft || draft.lines.length === 0) {
          return toolError("The draft has no products, so there is nothing to submit. Add products with add_to_draft first.");
        }
        if (!draft.customer) {
          return toolError(
            "The draft has no customer yet. Ask the user who the order is for, set it with add_to_draft (customer), then submit again. Nothing was saved.",
          );
        }
        const newOrder = { customer: draft.customer, items: draft.lines, orderDate: draft.order_date ?? undefined };
        const problem = orderInputProblem(newOrder);
        if (problem) return toolError(`${problem} Fix the draft with add_to_draft, then submit again.`);

        // 2. Hold exactly that version of the draft while the order is saved.
        const claim = await state.claimForSubmit(draft.version, Date.now());
        if (claim.status === "busy") {
          return toolError(
            "This draft is already being submitted by another call. Don't submit it again: wait a few seconds, then " +
              "call view_draft. If it's empty, the order was saved (list_orders shows it).",
          );
        }
        if (claim.status !== "claimed") {
          return toolError("The draft changed just now. Call view_draft, check it with the user, then submit again. Nothing was saved.");
        }

        // 3. Save the order in Neon. If that fails, free the draft unchanged.
        let saved: Awaited<ReturnType<typeof saveOrder>>;
        try {
          saved = await saveOrder(tenant, newOrder, "submit_draft");
        } catch (error) {
          await state.releaseSubmit(draft.version).catch((releaseError: unknown) => {
            // The hold runs out by itself after a minute.
            log.error("submit_draft: could not release the draft", describeForLog(releaseError));
          });
          throw error; // withStorageErrors logs it and answers that nothing was saved
        }
        if (!("ok" in saved)) {
          await state.releaseSubmit(draft.version);
          return toolError(`${saved.content[0].text} The draft is unchanged: fix it with add_to_draft, then submit again.`);
        }
        const order = saved.order;

        // 4. The order exists now. Empty the draft, but never report this call
        // as failed from here on: a "failed" answer would invite a second
        // submit, and a second order.
        let draftCleared = false;
        let note: string;
        try {
          draftCleared = await state.finishSubmit(draft.version);
          note = draftCleared
            ? "The draft was emptied."
            : "The draft changed while the order was being saved, so it was kept. Call view_draft and remove what is already in this order before submitting again.";
        } catch (error) {
          log.error("submit_draft: the order was saved but the draft could not be emptied", describeForLog(error));
          note = `The draft could not be emptied. Don't submit it again: order ${order.order_number} already exists. Call clear_draft.`;
        }

        const result: SubmittedDraft = { ...order, draft_cleared: draftCleared };
        return {
          content: [{ type: "text" as const, text: `${createdOrderText(order)}\n\n${note}` }],
          structuredContent: result,
        };
      });
    },
  );
}
