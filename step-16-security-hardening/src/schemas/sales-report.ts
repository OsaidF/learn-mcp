import { z } from "zod";

// The shapes of a year-end sales report (step 13): what the Workflow saves in
// sales_reports.report, and what the report tools return. Imports nothing but
// zod, like every file in src/schemas/.

export const ReportStatus = z.enum([
  "queued",
  "running",
  // A report longer than a year waits here for the user who started it to confirm its size (step 14).
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  // The user cancelled it, declined its size, didn't answer, or was removed while it waited (step 14).
  "cancelled",
]);
export type ReportStatus = z.infer<typeof ReportStatus>;

/** Statuses after which nothing more will change. */
export const FINISHED_STATUSES: readonly ReportStatus[] = ["published", "refused", "expired", "failed", "cancelled"];

/** Statuses of a report still being worked on: it can still be cancelled. */
export const UNFINISHED_STATUSES: readonly ReportStatus[] = ["queued", "running", "awaiting_confirmation", "awaiting_approval"];

const MonthText = z.string().describe("YYYY-MM");

/** Top products and customers kept in a report; the rest are summed into one "other" line. */
export const REPORT_TOP = 20;

const Money = z.number().describe("Revenue: quantity times the price on each order line, in the company's currency.");

export const ReportMonth = z.object({
  month: z.string().describe("YYYY-MM"),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: Money,
});

export const ReportProduct = z.object({
  product: z.string(),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: Money,
});

export const ReportCustomer = z.object({
  customer: z.string(),
  orders: z.number().int(),
  revenue: Money,
});

/** The finished report, as saved in Neon. A few KB at most: months are 12 lines, products and customers are capped. */
export const SalesReport = z.object({
  year: z.number().int().describe("The first year the report covers."),
  from_month: MonthText.describe("The first month the report covers."),
  to_month: MonthText.describe("The last month the report covers (included)."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: Money,
  products: z.number().int().describe("Distinct products sold in the year."),
  customers: z.number().int().describe("Distinct customers who ordered in the year."),
  months: z.array(ReportMonth).describe("Every month of the period, oldest first; months with no orders show zeros."),
  top_products: z.array(ReportProduct).describe(`The ${REPORT_TOP} best-selling products by revenue.`),
  other_products: z.object({ products: z.number().int(), revenue: Money }).describe("Every product not in top_products, summed."),
  top_customers: z.array(ReportCustomer).describe(`The ${REPORT_TOP} biggest customers by revenue.`),
  other_customers: z.object({ customers: z.number().int(), revenue: Money }).describe("Every customer not in top_customers, summed."),
  pages: z.number().int().describe("How many pages of orders the Workflow read to build it."),
});
export type SalesReport = z.infer<typeof SalesReport>;

export const ReportStarted = z.object({
  report_id: z.string().describe("Pass this to get_report_status to follow the report, and to approve_report once it is ready."),
  year: z.number().int().describe("The first year the report covers."),
  from_month: MonthText,
  to_month: MonthText,
  status: ReportStatus,
  already_running: z.boolean().describe("True if this user already had a report for this year in progress, which is returned instead of a new one."),
});
export type ReportStarted = z.infer<typeof ReportStarted>;

/** A short form of the report for the status tool: enough to read out, small enough for the model's context. */
export const ReportDigest = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenue: Money,
  products: z.number().int(),
  customers: z.number().int(),
  months: z.array(ReportMonth),
  top_products: z.array(ReportProduct).describe("The 3 best-selling products."),
  top_customers: z.array(ReportCustomer).describe("The 3 biggest customers."),
});
export type ReportDigest = z.infer<typeof ReportDigest>;

export const ReportState = z.object({
  report_id: z.string(),
  year: z.number().int().describe("The first year the report covers."),
  from_month: MonthText,
  to_month: MonthText,
  status: ReportStatus,
  finished: z.boolean().describe("True once nothing more will change: published, refused, expired, failed or cancelled."),
  started_by_you: z.boolean(),
  current_step: z.string().nullable().describe("What the Workflow is doing now, while it runs."),
  pages_done: z.number().int(),
  pages_total: z.number().int().nullable().describe("How many pages of orders the run will read, once it has counted them."),
  orders_total: z.number().int().nullable().describe("How many orders the period has, once the run has counted them."),
  run_status: z.string().nullable().describe("The Workflows engine's own status for the run (running, waiting, complete, errored...), when it still has it."),
  reason: z.string().nullable().describe("Why the report was refused, expired, failed or cancelled, if it was."),
  error: z.string().nullable().describe("The engine's error for a failed run, if any."),
  created_at: z.string(),
  updated_at: z.string(),
  finished_at: z.string().nullable(),
  published_at: z.string().nullable(),
  summary: ReportDigest.nullable().describe("The report, in short, once it is built (awaiting_approval or published)."),
});
export type ReportState = z.infer<typeof ReportState>;

/**
 * A finished report task's result (generate_sales_report through tasks/get):
 * the report's state, plus the WHOLE saved report (all top products and
 * customers, not the status tool's short form). A few KB at most.
 */
export const ReportTaskResult = ReportState.extend({
  report: SalesReport.nullable().describe("The full report, once it is built."),
});
export type ReportTaskResult = z.infer<typeof ReportTaskResult>;

export const ReportStatusOutput = z.object({
  reports: z.array(ReportState).describe("The report asked for, or the latest reports this user may see, newest first."),
});
export type ReportStatusOutput = z.infer<typeof ReportStatusOutput>;

export const ApprovalSent = z.object({
  report_id: z.string(),
  status: ReportStatus.describe("awaiting_approval while the Workflow publishes it; call get_report_status to see it published."),
});
export type ApprovalSent = z.infer<typeof ApprovalSent>;
