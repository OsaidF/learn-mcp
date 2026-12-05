import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { listOrders, OrderSummary } from "../db/orders";
import { forTenant } from "../db/tenant";
import { decodeCursor, encodeCursor } from "./cursor";
import { toolError, withStorageErrors } from "./errors";
import { checkPeriod, describePeriod, EndDate, StartDate } from "./period";
import { markdownTable } from "./table";

const ListOrdersOutput = z.object({
  orders: z.array(OrderSummary).describe("This page of orders, newest first."),
  matching: z
    .number()
    .int()
    .nullable()
    .describe("How many orders match the filters in all. Given on the first page only (null on later pages)."),
  next_cursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor, with the same filters, to get the next page. null when this is the last page."),
});

const COLUMNS = ["order_number", "order_date", "customer", "items", "total"];

export function registerListOrders(server: McpServer, db: Hyperdrive | undefined): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the user's company's orders, newest first, one page at a time: order number, date, customer, " +
        "what was ordered and the total paid. Use this when the user wants to see or look through individual " +
        "orders, for example 'show me last week's orders' or 'what did Harbor Lane Café order in March?'. " +
        "Filter by period, customer and product; all filters are optional and combine. " +
        "The first page also says how many orders match in all. If next_cursor is not null and the user wants " +
        "more, call again with the same filters and that cursor. Don't page through everything to add up " +
        "numbers: for totals by month, product or customer, use get_sales_summary instead.",
      inputSchema: z.object({
        start_date: StartDate,
        end_date: EndDate,
        customer: z
          .string()
          .trim()
          .min(2)
          .max(100)
          .optional()
          .describe("Only this customer's orders: part of the customer's name (any case), or their exact email."),
        product: z
          .string()
          .trim()
          .min(2)
          .max(100)
          .optional()
          .describe("Only orders that include this product: part of its name, any case."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50."),
        cursor: z
          .string()
          .max(500)
          .optional()
          .describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ start_date, end_date, customer, product, limit, cursor }, ctx) => {
      const periodError = checkPeriod(start_date, end_date);
      if (periodError) return periodError;

      const filters = { startDate: start_date, endDate: end_date, customer, product };
      const decoded = cursor ? await decodeCursor(cursor, filters) : undefined;
      if (decoded && !decoded.ok) {
        return toolError(
          decoded.reason === "other_filters"
            ? "That cursor belongs to a list with different filters. Call list_orders again with the same filters " +
                "as the page it came from, or start a new list by leaving cursor out."
            : "That cursor isn't one list_orders gave out. Pass next_cursor exactly as returned, or leave cursor out to start from the newest order.",
        );
      }

      return withStorageErrors("list_orders", "Try again in a moment.", async () => {
        const caller = getCaller(ctx);
        const page = await forTenant(db, caller, "read", (tx) => listOrders(tx, filters, limit, decoded?.position));
        const next_cursor = page.hasMore && page.last ? await encodeCursor(page.last, filters) : null;

        const which = [
          customer ? `customer "${customer}"` : null,
          product ? `product "${product}"` : null,
        ].filter(Boolean);
        const scope = `${describePeriod(start_date, end_date)}${which.length > 0 ? `, ${which.join(", ")}` : ""}`;
        const count =
          page.matching !== null ? `${page.matching} order${page.matching === 1 ? "" : "s"} match ${scope}.` : `Next page of orders ${scope}.`;

        let text: string;
        if (page.orders.length === 0) {
          text = cursor
            ? "No more orders: that was the last page."
            : `No orders match ${scope}. Try a wider period, or check the customer or product name.`;
        } else {
          text =
            `${count} Showing ${page.orders.length}, newest first:\n${markdownTable(COLUMNS, page.orders)}\n\n` +
            (next_cursor ? `More orders: call list_orders with the same filters and cursor "${next_cursor}".` : "That's the last page.");
        }
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { orders: page.orders, matching: page.matching, next_cursor },
        };
      });
    },
  );
}
