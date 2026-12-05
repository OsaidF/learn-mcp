import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { GroupBy, MAX_MONTHS, salesSummary, Totals } from "../db/summary";
import { forTenant } from "../db/tenant";
import { withStorageErrors } from "./errors";
import { checkPeriod, describePeriod, EndDate, StartDate } from "./period";
import { markdownTable } from "./table";

const Cell = z.union([z.string(), z.number(), z.null()]);

const SalesSummaryOutput = z.object({
  group_by: GroupBy,
  period: z.object({
    startDate: z.string().nullable().describe("First day included, or null for the first order."),
    endDate: z.string().nullable().describe("Last day included, or null for the latest order."),
  }),
  totals: Totals.describe("The whole period, whatever rows are shown."),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z
    .array(z.record(z.string(), Cell))
    .describe("By month: oldest first. By product or customer: highest revenue first. Revenue is what was paid on each order line."),
  not_shown: z
    .object({ groups: z.number().int(), revenue: z.number() })
    .describe("Months, products or customers left out of rows, and their revenue together: the rows plus this equal the totals."),
});

export function registerGetSalesSummary(server: McpServer, db: Hyperdrive | undefined): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals of the user's company's sales for a period (orders, units, revenue, first and last order), " +
        "broken down by month, by product or by customer. Use this for 'how did we do this quarter?', " +
        "'sales by month this year', 'which products sold best in March?' or 'who are our biggest customers?'. " +
        `By month gives every month in the period (the latest ${MAX_MONTHS} at most); by product or customer gives the top ` +
        "ones by revenue, and not_shown sums up the rest, so the rows and not_shown always add up to the totals. " +
        "Dates are optional (YYYY-MM-DD, both inclusive); leave them out for all time. " +
        "To see individual orders, use list_orders; for other questions (cities, price changes, inactive " +
        "customers), use answer_business_question.",
      inputSchema: z.object({
        group_by: GroupBy.describe("'month', 'product' or 'customer'."),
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
    },
    async ({ group_by, start_date, end_date, limit }, ctx) => {
      const periodError = checkPeriod(start_date, end_date);
      if (periodError) return periodError;

      return withStorageErrors("get_sales_summary", "Try again in a moment.", async () => {
        const caller = getCaller(ctx);
        const summary = await forTenant(db, caller, "read", (tx) =>
          salesSummary(tx, group_by, { startDate: start_date, endDate: end_date, limit }),
        );
        const rows = summary.rows as Record<string, z.infer<typeof Cell>>[];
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
