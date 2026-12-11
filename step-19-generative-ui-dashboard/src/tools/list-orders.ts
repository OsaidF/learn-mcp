import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CursorText, plainLine } from "../schemas/plain-text";
import { getTenant } from "../tenant/context";
import { listOrders } from "../db/orders";
import { ListOrdersOutput } from "../schemas/orders";
import { forTenant } from "../db/tenant";
import { decodeCursor, encodeCursor } from "./cursor";
import { toolError, withStorageErrors } from "./errors";
import { checkPeriod, describePeriod, EndDate, StartDate } from "./period";
import { markdownTable } from "./table";
import { WIDGETS } from "../widgets/resources";

const COLUMNS = ["order_number", "order_date", "customer", "items", "total", "note"];

export function registerListOrders(server: McpServer): void {
  // registerAppTool is registerTool plus the MCP Apps link: _meta.ui.resourceUri
  // tells hosts that support MCP Apps to show the orders-table widget with the
  // result. Hosts without it ignore _meta and show the text answer below, so
  // the handler returns both: text for the model and plain clients,
  // structuredContent for the widget.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Shows individual orders: in apps with widgets, an orders table the user can sort and page through. " +
        "Pick this when the user wants to see, find, check or go through specific orders, the rows themselves: " +
        "'show me last week's orders', 'what did Harbor Lane Café order in March?', 'find the orders with oat milk', " +
        "'what was our most recent order?'. Each row: order number, date, customer, what was ordered, total paid. " +
        "Filter by period, customer, product and a smallest total (all optional, they combine): for 'big orders' or 'orders " +
        "over the large-sale threshold', pass min_total = the sales_threshold from get_company_settings. The first page says how many orders " +
        "match; when next_cursor is not null, more orders match, and the same filters with that cursor return the next page. " +
        "Not for totals, trends or rankings (how much, which sold best, by month): use get_sales_summary, which adds " +
        "them up and shows a chart; for an overview with several views, show_sales_dashboard. " +
        "In apps with widgets, the table already shows every row of the page.",
      inputSchema: z.object({
        start_date: StartDate,
        end_date: EndDate,
        customer: plainLine(2, 100)
          .optional()
          .describe("Only this customer's orders: part of the customer's name (any case), or their exact email."),
        product: plainLine(2, 100)
          .optional()
          .describe("Only orders that include this product: part of its name, any case."),
        min_total: z
          .number()
          .min(0)
          .max(1_000_000_000)
          .optional()
          .describe("Only orders whose total is at least this much, in the company's currency. For large orders, the company's sales_threshold."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50."),
        cursor: CursorText
          .optional()
          .describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
    },
    async ({ start_date, end_date, customer, product, min_total, limit, cursor }, ctx) => {
      const periodError = checkPeriod(start_date, end_date);
      if (periodError) return periodError;

      const filters = { startDate: start_date, endDate: end_date, customer, product, minTotal: min_total };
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
        const tenant = getTenant(ctx);
        const page = await forTenant(tenant, "read", (tx) => listOrders(tx, filters, limit, decoded?.position));
        const next_cursor = page.hasMore && page.last ? await encodeCursor(page.last, filters) : null;

        const which = [
          customer ? `customer "${customer}"` : null,
          product ? `product "${product}"` : null,
          min_total !== undefined ? `total at least ${min_total}` : null,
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
