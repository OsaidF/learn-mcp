import { z } from "zod";

// The shapes get_sales_summary takes and returns, in a file that imports
// nothing but zod, so the server (src/tools/get-sales-summary.ts) and the
// SalesChart widget (widgets/sales-chart) share one definition.

export const GroupBy = z.enum(["month", "product", "customer"]);
export type GroupBy = z.infer<typeof GroupBy>;

export const Totals = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number().describe("Everything paid in the period, rounded to cents."),
  first_order: z.string().nullable().describe("Date of the first order in the period (YYYY-MM-DD), or null if none."),
  last_order: z.string().nullable().describe("Date of the last order in the period (YYYY-MM-DD), or null if none."),
});
export type Totals = z.infer<typeof Totals>;

const Cell = z.union([z.string(), z.number(), z.null()]);
export type Cell = z.infer<typeof Cell>;

export const SalesSummaryOutput = z.object({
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
export type SalesSummaryOutput = z.infer<typeof SalesSummaryOutput>;

// The arguments as the widget sees them (ontoolinput). Loose on purpose: the
// tool's own input schema is the one that enforces limits.
export const SalesSummaryArgs = z.object({
  group_by: GroupBy.optional(),
  start_date: z.string().optional(),
  end_date: z.string().optional(),
  limit: z.number().optional(),
});
export type SalesSummaryArgs = z.infer<typeof SalesSummaryArgs>;
