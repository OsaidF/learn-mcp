import { z } from "zod";
import { answerQuestion, IN_PERIOD, type QuestionName } from "./questions";
import type { Row, Tx } from "./tenant";

// get_sales_summary: totals for a period, grouped by month, product or customer.
//
// The grouped rows are not new SQL: they are the reviewed queries behind
// answer_business_question (monthly_revenue, top_products, best_customers),
// run through the same answerQuestion function. This file adds only the
// totals for the whole period, so the model can say "these 5 products are
// 62% of revenue" without fetching every row.

export const GroupBy = z.enum(["month", "product", "customer"]);
export type GroupBy = z.infer<typeof GroupBy>;

const QUESTION_FOR: Record<GroupBy, QuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

// A month row is small, but a five-year period still has 60 of them. Keep the
// latest ones; the totals still cover the whole period.
export const MAX_MONTHS = 24;

// $1 company (added by tx.queryForCompany), $2 start date, $3 end date.
const TOTALS_SQL = `
  select count(distinct o.order_id)::int as orders,
         coalesce(sum(oi.quantity), 0)::int as units,
         coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 as revenue,
         count(distinct to_char(o.order_date, 'YYYY-MM'))::int as months,
         count(distinct oi.product_id)::int as products,
         count(distinct o.customer_id)::int as customers,
         to_char(min(o.order_date), 'YYYY-MM-DD') as first_order,
         to_char(max(o.order_date), 'YYYY-MM-DD') as last_order
    from orders o
    join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
   where o.org_id = $1 and ${IN_PERIOD}`;

export const Totals = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number().describe("Everything paid in the period, rounded to cents."),
  first_order: z.string().nullable().describe("Date of the first order in the period (YYYY-MM-DD), or null if none."),
  last_order: z.string().nullable().describe("Date of the last order in the period (YYYY-MM-DD), or null if none."),
});
export type Totals = z.infer<typeof Totals>;

export type Summary = {
  rows: Row[];
  totals: Totals;
  /** How many groups (months, products or customers) the period has in all. */
  groups: number;
  /** The groups not in rows, and their revenue: what makes the shown rows add up to the totals. */
  notShown: { groups: number; revenue: number };
};

export async function salesSummary(
  tx: Tx,
  groupBy: GroupBy,
  options: { startDate?: string; endDate?: string; limit: number },
): Promise<Summary> {
  const [grouped, totalsRows] = await Promise.all([
    answerQuestion(tx, QUESTION_FOR[groupBy], options),
    tx.queryForCompany(TOTALS_SQL, [options.startDate ?? null, options.endDate ?? null]),
  ]);
  const totalsRow = totalsRows[0] ?? {};
  const totals = Totals.parse(totalsRow);
  const groups = Number(totalsRow[groupBy === "month" ? "months" : groupBy === "product" ? "products" : "customers"] ?? 0);

  // monthly_revenue returns every month, oldest first: keep the latest MAX_MONTHS.
  const rows = groupBy === "month" ? grouped.slice(-MAX_MONTHS) : grouped;
  const shownRevenue = rows.reduce((sum, row) => sum + Number(row.revenue ?? 0), 0);
  return {
    rows,
    totals,
    groups,
    notShown: {
      groups: Math.max(groups - rows.length, 0),
      // Rounded to cents: the shown rows are already rounded, so float noise would show otherwise.
      revenue: Math.max(Math.round((totals.revenue - shownRevenue) * 100) / 100, 0),
    },
  };
}
