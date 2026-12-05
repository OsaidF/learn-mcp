import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { CreatedOrder, createOrder, OrderRejected } from "../db/create-order";
import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { toolError, withStorageErrors } from "./errors";
import { markdownTable } from "./table";

const Item = z.object({
  product: z.string().trim().min(1).max(100).describe("The product's exact name, any case, e.g. 'Espresso Beans 1kg'."),
  quantity: z.number().int().min(1).max(10_000).describe("Whole units, 1 to 10,000."),
});

// Postgres error codes that mean "the data changed or clashed", not "the
// database is down". Each gets advice the model can act on; the raw message
// (which can quote row values) goes to no one but the logs, as code only.
const CONSTRAINT_ADVICE: Record<string, string> = {
  "23505": "Another order was saved at the same moment and the order number clashed. Nothing was saved; try again.",
  "23503": "A customer or product changed while the order was being saved. Nothing was saved; check the names and try again.",
  "23514": "The database refused one of the values (for example a date before 2000). Nothing was saved; check the order and try again.",
};

export function registerCreateOrder(server: McpServer, db: Hyperdrive | undefined): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the user's company: one existing customer and one or more existing " +
        "products with quantities. Each line is priced at the product's current catalog price, and the order " +
        "gets the next order number (SO-...). Use this only when the user asks to record, place or enter an " +
        "order, and confirm the customer, products and quantities with them first: every call creates a new " +
        "order, so never call it twice for the same request. It can't create customers or products, change " +
        "prices or edit existing orders. Use exact names (list_orders and get_sales_summary show them).",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(2)
          .max(200)
          .describe("The customer's exact name (any case) or email, e.g. 'Harbor Lane Café'."),
        items: z
          .array(Item)
          .min(1)
          .max(50)
          .describe("What was ordered: 1 to 50 lines, each product at most once (add up quantities instead)."),
        order_date: z.iso
          .date()
          .optional()
          .describe(
            "The day of the sale, YYYY-MM-DD. Leave out for today (UTC); pass the user's own date if they are in another time zone.",
          ),
      }),
      outputSchema: CreatedOrder,
      // Not read-only: it writes. Not destructive: it only adds, never changes
      // or removes existing data. Not idempotent: the same call twice records
      // two orders. Closed world: it touches only this server's database.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date }, ctx) => {
      // Checks that need no database: fail fast, with the fix in the message.
      // Each product once: an order has one line per product (its key is order + product).
      const seen = new Set<string>();
      const repeated = new Set<string>();
      for (const item of items) {
        const key = item.product.toLowerCase();
        if (seen.has(key)) repeated.add(item.product);
        seen.add(key);
      }
      if (repeated.size > 0) {
        return toolError(
          `${[...repeated].map((p) => `"${p}"`).join(", ")} appears more than once. List each product once and add up its quantities. Nothing was saved.`,
        );
      }
      if (order_date) {
        // Up to one day ahead of UTC, because the user's "today" can be
        // tomorrow in UTC terms (Asia and the Pacific are ahead of it).
        const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        if (order_date > latest) {
          return toolError(`order_date ${order_date} is in the future. Use the day the sale happened (today or earlier). Nothing was saved.`);
        }
        if (order_date < "2000-01-01") {
          return toolError(`order_date ${order_date} is before 2000-01-01, the earliest date this database accepts. Nothing was saved.`);
        }
      }

      return withStorageErrors("create_order", "Nothing was saved; try again in a moment.", async () => {
        const caller = getCaller(ctx);
        let order: CreatedOrder;
        try {
          order = await forTenant(db, caller, "write", (tx) => createOrder(tx, { customer, items, orderDate: order_date }));
        } catch (error) {
          if (error instanceof OrderRejected) return toolError(error.message);
          const code = (error as { code?: unknown }).code;
          if (typeof code === "string" && CONSTRAINT_ADVICE[code]) {
            console.warn("create_order refused by a constraint", describeForLog(error));
            return toolError(CONSTRAINT_ADVICE[code]);
          }
          throw error; // anything else: withStorageErrors logs it and answers generically
        }

        const text =
          `Created order ${order.order_number} for ${order.customer}, dated ${order.order_date}:\n` +
          `${markdownTable(["product", "quantity", "unit_price", "line_total"], order.lines)}\n\n` +
          `Total: ${order.total}. Prices are today's catalog prices.`;
        return { content: [{ type: "text" as const, text }], structuredContent: order };
      });
    },
  );
}
