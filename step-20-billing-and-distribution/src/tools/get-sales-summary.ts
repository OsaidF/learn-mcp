import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { MAX_MONTHS, salesSummary } from "../db/summary";
import { type Cell, GroupBy, SalesSummaryOutput } from "../schemas/sales";
import { forTenant } from "../db/tenant";
import { withStorageErrors } from "./errors";
import { checkPeriod, describePeriod, EndDate, StartDate } from "./period";
import { markdownTable } from "./table";
import { WIDGETS } from "../widgets/resources";

export function registerGetSalesSummary(server: McpServer): void {
  // Linked to the sales-chart widget (_meta.ui.resourceUri). Hosts without
  // MCP Apps show the text answer instead, so both are returned.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Shows sales added up: in apps with widgets, a chart (columns over time, or ranked bars) with the period's " +
        "total revenue, orders and units; the user can switch it between month, product and customer. " +
        `Pick this when the user asks how much, how sales went, a trend, or who or what sold best: group_by 'month' ` +
        "for 'how did we do this year?', 'sales by month', 'are we growing?'; 'product' for 'best sellers', 'top " +
        "products in March'; 'customer' for 'biggest customers', 'who spent the most last quarter?'. " +
        `By month gives every month in the period (the latest ${MAX_MONTHS} at most); by product or customer gives the ` +
        "top ones by revenue, and not_shown sums up the rest, so the rows and not_shown add up to the totals. " +
        "Dates are optional (YYYY-MM-DD, both inclusive); leave them out for all time. " +
        "Not for individual orders (use list_orders) or for cities, categories, price changes, order sizes, slow " +
        "sellers or customers who stopped ordering (use answer_business_question). " +
        "For an overview, a forecast, a comparison with an earlier period or several views at once, use show_sales_dashboard. " +
        "In apps with widgets, the chart already shows every row.",
      inputSchema: z.object({
        group_by: GroupBy.describe(
          "'month' for change over time (trends, growth, a year by month); 'product' for best or top sellers; " +
            "'customer' for biggest or top customers.",
        ),
        start_date: StartDate,
        end_date: EndDate,
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("How many products or customers to list, highest revenue first. 1 to 25. Ignored for months."),
      }),
      outputSchema: SalesSummaryOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
    },
    async ({ group_by, start_date, end_date, limit }, ctx) => {
      const periodError = checkPeriod(start_date, end_date);
      if (periodError) return periodError;

      return withStorageErrors("get_sales_summary", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const summary = await forTenant(tenant, "read", (tx) =>
          salesSummary(tx, group_by, { startDate: start_date, endDate: end_date, limit }),
        );
        const rows = summary.rows as Record<string, Cell>[];
        const columns = rows[0] ? Object.keys(rows[0]) : [];
        const { totals, notShown } = summary;
        const when = describePeriod(start_date, end_date);

        let text: string;
        if (totals.orders === 0) {
          text = `No sales recorded for this company ${when}. Try a wider period.`;
        } else {
          const plural = { month: "months", product: "products", customer: "customers" }[group_by];
          const rest =
            notShown.groups > 0 ? `\n\nNot shown: ${notShown.groups} more ${plural}, ${notShown.revenue} in revenue together.` : "";
          text =
            `Sales ${when}: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue} ` +
            `(orders from ${totals.first_order} to ${totals.last_order}).\n\n` +
            `By ${group_by}:\n${markdownTable(columns, rows)}${rest}`;
        }
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            group_by,
            period: { startDate: start_date ?? null, endDate: end_date ?? null },
            totals,
            columns,
            rows,
            not_shown: notShown,
          },
        };
      });
    },
  );
}
