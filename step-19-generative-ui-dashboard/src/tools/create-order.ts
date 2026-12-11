import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { plainLine } from "../schemas/plain-text";
import { getTenant } from "../tenant/context";
import { CreatedOrder, OrderLine } from "../schemas/order-form";
import { toolError, withStorageErrors } from "./errors";
import { createdOrderText, orderInputProblem, saveOrder } from "./save-order";
import { checkWriteLimit } from "./rate-limit";

// The checks, the save and the summary text are shared with submit_draft
// (src/tools/save-order.ts), so both tools accept and refuse orders alike.

export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Saves a new sales order straight away, with no form: one existing customer and one or more existing " +
        "products with quantities, each line at the product's current catalog price, numbered SO-... . " +
        "To enter an order, call open_order_form instead: it shows a form where the user checks and saves it. " +
        "Use create_order only when the user can't see that form, after confirming the customer, products and " +
        "quantities with them in the chat. Every call creates a new order, so never call it twice for one request, " +
        "and never for an order the form already reported as created, or for the user's draft (submit_draft saves it). " +
        "It can't create customers or products, change prices or edit existing orders. Use exact names " +
        "(the order form, list_orders and get_sales_summary show them).",
      inputSchema: z.object({
        customer: plainLine(2, 200).describe("The customer's exact name (any case) or email, e.g. 'Harbor Lane Café'."),
        items: z
          .array(OrderLine)
          .min(1)
          .max(50)
          .describe("What was ordered: 1 to 50 lines, each product at most once (add up quantities instead)."),
        order_date: z.iso
          .date()
          .optional()
          .describe(
            "The day of the sale, YYYY-MM-DD. Leave out for today (UTC); pass the user's own date if they are in another time zone.",
          ),
        note: plainLine(1, 500)
          .optional()
          .describe("A short note the USER asked to put on the order, such as 'Deliver to the back door'. One line, at most 500 characters."),
      }),
      outputSchema: CreatedOrder,
      // Not read-only: it writes. Not destructive: it only adds, never changes
      // or removes existing data. Not idempotent: the same call twice records
      // two orders. Closed world: it touches only this server's database.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date, note }, ctx) => {
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("create_order", ctx);
      if (limited) return limited;
      // Checks that need no database: fail fast, with the fix in the message.
      const newOrder = { customer, items, orderDate: order_date, note };
      const problem = orderInputProblem(newOrder);
      if (problem) return toolError(problem);

      return withStorageErrors("create_order", "Nothing was saved; try again in a moment.", async () => {
        const saved = await saveOrder(getTenant(ctx), newOrder, "create_order");
        if (!("ok" in saved)) return saved; // a problem the model can fix; nothing was saved
        const order: CreatedOrder = saved.order;
        return { content: [{ type: "text" as const, text: createdOrderText(order) }], structuredContent: order };
      });
    },
  );
}
