import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type Row, type Tx } from "../db/tenant";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { describeForLog } from "../log";
import { APPROVAL_EVENT, type ApprovalEvent, type ReportParams } from "../reports/params";
import { createRun, runStatus as engineStatus, sendRunEvent } from "../reports/runs";
import { type ReportPeriod, periodDates, periodLabel, yearPeriod } from "../reports/period";
import {
  type ApprovalSent,
  FINISHED_STATUSES,
  type ReportDigest,
  ReportStarted,
  type ReportState,
  ReportStatus,
  ReportStatusOutput,
  SalesReport,
  ApprovalSent as ApprovalSentSchema,
} from "../schemas/sales-report";
import { getTenant, hasRole, type TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/names";
import { adminOnly, type ToolErrorResult, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { confirmLargeShare } from "../billing/share";
import { markdownTable } from "./table";
import { log } from "../observability/log";

// The year-end sales report tools (step 13). The report itself is built by a
// Cloudflare Workflow (src/reports/workflow.ts), long after the tool answers:
//
//   start_sales_report  records the report in Neon, starts a Workflow run whose
//                       ID is the report_id, and answers at once.
//   get_report_status   reads the report from Neon (the source of truth), then
//                       adds what the Workflows engine says about the run.
//   approve_report      admins only: sends the run the approval event its
//                       publish step is waiting for.
//
// Tenant isolation: every lookup starts in Neon, inside the caller's company
// (row-level security and org_id = $1). The Workflow binding is only ever
// asked about a report ID found there, so a guessed ID from another company
// never reaches the engine.

/** Reports listed when no report_id is given. */
const LATEST_REPORTS = 5;
/** Products and customers in the status tool's short form of a report. */
const DIGEST_TOP = 3;

const NOT_FOUND = (id: string) =>
  `No report ${id} was found among the reports this user can see. Call get_report_status with no report_id to list them.`;

// ------------------------------------------------------------ start_sales_report

/** A report started (or the one already in progress), or why none was. */
export type StartOutcome = { ok: true; started: ReportStarted } | { ok: false; error: ToolErrorResult };

/**
 * Records a report and starts its Workflow run, the one way every tool starts a
 * report (start_sales_report here, generate_sales_report in
 * sales-report-task.ts). The caller checks the rate limit first. Throws only
 * on a database error, which the caller's withStorageErrors turns into a
 * clear message.
 */
export async function startReport(
  tenant: TenantContext,
  period: ReportPeriod,
  options: { askToConfirm: boolean },
): Promise<StartOutcome> {
  const reportId = crypto.randomUUID();
  const { start, end } = periodDates(period);
  const year = Number(period.from_month.slice(0, 4));
  const label = { year, from_month: period.from_month, to_month: period.to_month };
  // 1. Record the report first, so get_report_status can see it at once
  //    and the Workflow has a row to update. One report in progress per
  //    user and period: the same request again returns the report already
  //    under way. The database's own guard is per user and FIRST YEAR (the
  //    partial unique index from migration 0012, kept so step 13's code keeps
  //    working on a database both share), so a different period starting in
  //    the same year waits until the first one is finished.
  const IN_PROGRESS = "('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')";
  const existing = await forTenant(tenant, "write", async (tx) => {
    const [same] = await tx.queryForCompany(
      `select report_id::text as report_id, status from sales_reports
        where org_id = $1 and created_by = $2 and period_start = $3::date and period_end = $4::date and status in ${IN_PROGRESS}`,
      [tenant.userId, start, end],
    );
    if (same) return { same };
    const inserted = await tx.queryForCompany(
      `insert into sales_reports (org_id, report_id, created_by, year, period_start, period_end)
       values ($1, $2::uuid, $3, $4, $5::date, $6::date)
       on conflict (org_id, created_by, year) where status in ('queued', 'running', 'awaiting_approval') do nothing
       returning report_id`,
      [reportId, tenant.userId, year, start, end],
    );
    if (inserted.length > 0) return null;
    const [busy] = await tx.queryForCompany(
      `select report_id::text as report_id, status, to_char(period_start, 'YYYY-MM') as from_month,
              to_char(period_end - interval '1 month', 'YYYY-MM') as to_month
         from sales_reports
        where org_id = $1 and created_by = $2 and year = $3 and status in ('queued', 'running', 'awaiting_approval')`,
      [tenant.userId, year],
    );
    return { busy };
  });
  if (existing?.same) {
    const status = ReportStatus.parse(existing.same.status);
    return { ok: true, started: { report_id: String(existing.same.report_id), ...label, status, already_running: true } };
  }
  // Two identical requests at once: the second lands here, on the first one's row.
  const busy = existing?.busy;
  if (busy && busy.from_month === period.from_month && busy.to_month === period.to_month) {
    return { ok: true, started: { report_id: String(busy.report_id), ...label, status: ReportStatus.parse(busy.status), already_running: true } };
  }
  if (existing) {
    const what = busy ? `${periodLabel({ from_month: String(busy.from_month), to_month: String(busy.to_month) })} (${String(busy.report_id)}, ${String(busy.status)})` : "";
    return {
      ok: false,
      error: toolError(
        `This user already has a report starting in ${year} in progress${what ? `: ${what}` : ""}. Only one report per starting year ` +
          "can be in progress at a time. Wait for it to be built (get_report_status), then start this one.",
      ),
    };
  }

  // 2. Start the run. Its ID is the report_id, and it carries the tenant
  //    envelope (no role: the Workflow re-checks the user itself).
  const params: ReportParams = { v: 2, envelope: tenantEnvelope(tenant), reportId, period, askToConfirm: options.askToConfirm };
  try {
    await createRun(params);
  } catch (error) {
    log.error("start_sales_report: the Workflow run could not be created", { requestId: tenant.requestId, ...describeForLog(error) });
    await forTenant(tenant, "write", (tx) =>
      tx.queryForCompany(
        `update sales_reports set status = 'failed', reason = $3, finished_at = now() where org_id = $1 and report_id = $2::uuid`,
        [reportId, "The report's background job could not be started."],
      ),
    );
    return { ok: false, error: toolError("The report couldn't be started, so nothing is being built. Try again in a moment.") };
  }
  return { ok: true, started: { report_id: reportId, ...label, status: "queued", already_running: false } };
}

/** The ordinary (not task) answer to starting a report: its ID, and how to follow it with get_report_status. */
export function startedResult(started: ReportStarted) {
  const period = periodLabel(started);
  const text = started.already_running
    ? `A ${period} report is already in progress for this user (${started.report_id}, ${started.status}). Call get_report_status with that report_id.`
    : `Started the ${period} sales report ${started.report_id}. It is built in the background; call get_report_status with this ` +
      "report_id to follow it. Once it is built, a company admin approves it with approve_report to publish it.";
  return { content: [{ type: "text" as const, text }], structuredContent: started };
}

function registerStartSalesReport(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts building a year-end sales report for the user's company in the background: totals for the year, revenue by " +
        "month, and the top products and customers. It takes a minute or more, so this answers at once with a report_id. " +
        "Then call get_report_status with that ID to follow it. When it is built, its status is awaiting_approval and a " +
        "company admin must approve it (approve_report) before it is published. If the user already has a report for that " +
        "year in progress, that one is returned instead of starting another.",
      inputSchema: ReportYearInput,
      outputSchema: ReportStarted,
      // Not read-only: it records a report and starts a run. Not destructive:
      // it only adds. Not idempotent in general (each finished report is a new
      // one), though a report still in progress is returned rather than doubled.
      annotations: START_ANNOTATIONS,
    },
    async (input, ctx) => {
      const { year } = input;
      const limited = await checkWriteLimit("start_sales_report", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      const thisYear = new Date().getUTCFullYear();
      if (year > thisYear) return toolError(`${year} hasn't happened yet. Pick ${thisYear} or an earlier year.`);
      return withStorageErrors("start_sales_report", "No report was started; try again in a moment.", async () => {
        // Step 20: on Free and Pro one report is a large share of the month's
        // allowance, so the user confirms it first, told how much it uses.
        const gate = await confirmLargeShare(ctx, tenant, "start_sales_report", input, { reports: 1 });
        if (gate) return gate;
        // One calendar year: never more than a year of orders, so never a size question.
        const outcome = await startReport(tenant, yearPeriod(year), { askToConfirm: false });
        return outcome.ok ? startedResult(outcome.started) : outcome.error;
      });
    },
  );
}

/** The input of both tools that start a report. */
export const ReportYearInput = z.object({
  year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, e.g. 2026. Not a future year."),
  // Step 20: for the two-call confirmation when a report is a large share of the plan.
  ...ConfirmationFields,
});

/** The annotations of both tools that start a report (see start_sales_report). */
export const START_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// ------------------------------------------------------------ get_report_status

/** The columns toState() reads, with the times as ISO 8601 text. */
export const REPORT_COLUMNS = `report_id::text as report_id, year, status, created_by, current_step, pages_done, pages_total, orders_total, reason, report,
            to_char(period_start, 'YYYY-MM') as from_month, to_char(period_end - interval '1 month', 'YYYY-MM') as to_month,
            to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
            to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as finished_at,
            to_char(published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as published_at`;

/** The reports this caller may see: an admin sees the company's, a member their own and the published ones. */
function visibleReports(tx: Tx, tenant: TenantContext, reportId: string | undefined): Promise<Row[]> {
  return tx.queryForCompany(
    `select ${REPORT_COLUMNS}
       from sales_reports
      where org_id = $1
        and ($2::uuid is null or report_id = $2::uuid)
        and ($3::boolean or created_by = $4 or status = 'published')
      order by created_at desc
      limit ${LATEST_REPORTS}`,
    [reportId ?? null, hasRole(tenant, "admin"), tenant.userId],
  );
}

/** What the Workflows engine says about a run. Null when it no longer has it (finished runs are kept only a few days). */
async function runStatus(reportId: string): Promise<{ status: string; error: string | null } | null> {
  try {
    const status = await engineStatus(reportId);
    return { status: status.status, error: status.error ? `${status.error.name}: ${status.error.message}` : null };
  } catch {
    return null;
  }
}

function digest(report: SalesReport): ReportDigest {
  return {
    orders: report.orders,
    units: report.units,
    revenue: report.revenue,
    products: report.products,
    customers: report.customers,
    months: report.months,
    top_products: report.top_products.slice(0, DIGEST_TOP),
    top_customers: report.top_customers.slice(0, DIGEST_TOP),
  };
}

export async function toState(row: Row, tenant: TenantContext): Promise<ReportState> {
  const status = ReportStatus.parse(row.status);
  const report = row.report ? SalesReport.safeParse(row.report) : null;
  const run = await runStatus(String(row.report_id));
  return {
    report_id: String(row.report_id),
    year: Number(row.year),
    from_month: String(row.from_month),
    to_month: String(row.to_month),
    status,
    finished: FINISHED_STATUSES.includes(status),
    started_by_you: row.created_by === tenant.userId,
    current_step: (row.current_step as string | null) ?? null,
    pages_done: Number(row.pages_done),
    pages_total: row.pages_total == null ? null : Number(row.pages_total),
    orders_total: row.orders_total == null ? null : Number(row.orders_total),
    run_status: run?.status ?? null,
    reason: (row.reason as string | null) ?? null,
    error: run?.error ?? null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    finished_at: (row.finished_at as string | null) ?? null,
    published_at: (row.published_at as string | null) ?? null,
    summary: report?.success ? digest(report.data) : null,
  };
}

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function stateText(r: ReportState): string {
  const what =
    r.status === "queued" || r.status === "running"
      ? `still being built${r.current_step ? ` (${r.current_step})` : ""}`
      : r.status === "awaiting_confirmation"
        ? `waiting for the user who started it to confirm its size (${r.orders_total ?? "?"} orders)`
        : r.status === "awaiting_approval"
          ? "built, waiting for a company admin to approve it (approve_report)"
          : r.status;
  const head =
    `Report ${r.report_id} for ${periodLabel(r)}: ${what}.` +
    (r.reason ? ` Reason: ${r.reason}` : "") +
    (r.error ? ` Run error: ${r.error}` : "");
  if (!r.summary) return head;
  const s = r.summary;
  return [
    head,
    `${s.orders} orders, ${s.units} units, revenue ${money(s.revenue)}; ${s.products} products sold to ${s.customers} customers.`,
    `By month:\n${markdownTable(["month", "orders", "units", "revenue"], s.months)}`,
    `Top products:\n${markdownTable(["product", "orders", "units", "revenue"], s.top_products)}`,
    `Top customers:\n${markdownTable(["customer", "orders", "revenue"], s.top_customers)}`,
  ].join("\n\n");
}

function registerGetReportStatus(server: McpServer): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows how a sales report (start_sales_report or generate_sales_report) is going: its status (queued, running, " +
        "awaiting_confirmation, awaiting_approval, published, refused, expired, failed or cancelled), the step it is on and " +
        "pages read so far, any error, and once it is built, a short summary: totals, " +
        `revenue by month and the top ${DIGEST_TOP} products and customers. Pass the report_id the start tool returned; ` +
        `leave it out to see the ${LATEST_REPORTS} latest reports. Members see their own reports and published ones; admins ` +
        "see all of the company's. A report still being built changes from call to call: wait a few seconds between checks.",
      inputSchema: z.object({
        report_id: z.uuid().optional().describe("The report_id from start_sales_report. Leave out for the latest reports."),
      }),
      outputSchema: ReportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }, ctx) => {
      const tenant = getTenant(ctx);
      return withStorageErrors("get_report_status", "Try again in a moment.", async () => {
        const rows = await forTenant(tenant, "read", (tx) => visibleReports(tx, tenant, report_id));
        // The same words whether the report doesn't exist, is a colleague's
        // unpublished one, or belongs to another company.
        if (report_id && rows.length === 0) return toolError(NOT_FOUND(report_id));
        const reports = await Promise.all(rows.map((row) => toState(row, tenant)));
        const output: ReportStatusOutput = { reports };
        const text = reports.length === 0 ? "There are no sales reports this user can see yet." : reports.map(stateText).join("\n\n---\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: output };
      });
    },
  );
}

// ------------------------------------------------------------ approve_report

function registerApproveReport(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approves a built year-end sales report so it is published, for company admins. The report must be awaiting_approval " +
        "(check with get_report_status first, and show the user the summary). Publishing happens in the background a moment " +
        "later, after the server re-checks that the approver is still an admin; call get_report_status to see it published. " +
        "Approving a report that is already published changes nothing.",
      inputSchema: z.object({
        report_id: z.uuid().describe("The report_id of a report whose status is awaiting_approval."),
        ...ConfirmationFields,
      }),
      outputSchema: ApprovalSentSchema,
      // Not read-only: it publishes the report. Not destructive: nothing is
      // removed or overwritten. Idempotent: approving twice publishes once.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const { report_id } = input;
      const limited = await checkWriteLimit("approve_report", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "admin")) return adminOnly("approve sales reports");

      return withStorageErrors("approve_report", "Nothing was approved; try again in a moment.", async () => {
        const [row] = await forTenant(tenant, "read", (tx) =>
          tx.queryForCompany(
            "select status, created_by, period_start::text as period_start, period_end::text as period_end from sales_reports where org_id = $1 and report_id = $2::uuid",
            [report_id],
          ),
        );
        if (!row) return toolError(NOT_FOUND(report_id));
        const status = ReportStatus.parse(row.status);

        if (status === "published") {
          const sent: ApprovalSent = { report_id, status };
          return { content: [{ type: "text" as const, text: `Report ${report_id} is already published. Nothing changed.` }], structuredContent: sent };
        }
        // Only a run that is WAITING may be approved. Workflows keeps an event
        // sent early and delivers it when the run reaches its wait, so without
        // this check an admin could approve a report before anyone has seen it.
        if (status === "queued" || status === "running") {
          return toolError(`Report ${report_id} is still being built, so it can't be approved yet. Call get_report_status, and approve it once its status is awaiting_approval.`);
        }
        if (status !== "awaiting_approval") {
          return toolError(`Report ${report_id} can't be approved because it is ${status}. Call get_report_status to see why, and start a new report if needed.`);
        }

        // Step 16: publishing can't be undone with these tools, so a person
        // confirms it. Segregation of duties (SECURITY.md R13): an admin may
        // approve their own report, but the form says so plainly.
        const own = row.created_by === tenant.userId ? " You started this report yourself, so no second person has checked it." : "";
        const gate = await confirmBeforeActing(ctx, {
          tool: "approve_report",
          args: input,
          summary: `This will publish sales report ${report_id} (${String(row.period_start)} to ${String(row.period_end)}) for the whole company. A published report can't be unpublished.${own}`,
          word: "PUBLISH",
        });
        if (gate) return gate;

        const payload: ApprovalEvent = { approverId: tenant.userId, requestId: tenant.requestId };
        try {
          await sendRunEvent(report_id, APPROVAL_EVENT, payload);
        } catch (error) {
          log.error("approve_report: the approval could not be sent", { requestId: tenant.requestId, ...describeForLog(error) });
          return toolError(`The approval for report ${report_id} couldn't be delivered, so nothing was published. Try again in a moment.`);
        }
        log.info("approve_report: approval sent", { orgId: tenant.orgId, approverId: tenant.userId, requestId: tenant.requestId, reportId: report_id });

        const sent: ApprovalSent = { report_id, status: "awaiting_approval" };
        return {
          content: [
            {
              type: "text" as const,
              text: `Approval sent for report ${report_id}. It is published in the background in a moment; call get_report_status to confirm it shows as published.`,
            },
          ],
          structuredContent: sent,
        };
      });
    },
  );
}

export function registerSalesReportTools(server: McpServer): void {
  registerStartSalesReport(server);
  registerGetReportStatus(server);
  registerApproveReport(server);
}
