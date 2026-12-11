import { forTenant, type Tx } from "../db/tenant";
import type { SalesReport } from "../schemas/sales-report";
import { resolveTenant, type Refusal } from "../tenant/context";
import { companyUsage } from "../billing/company-usage-stub";
import { serviceIdentity } from "../tenant/service";
import type { ReportParams } from "./params";
import { countOrders, type Page, type PageCursor, readPage } from "./aggregate";
import { monthCount, periodLabel } from "./period";
import { log } from "../observability/log";

// Everything the sales-report Workflow reads from and writes to the databases.
//
// The Workflow runs long after start_sales_report answered, with no user
// request behind it. So:
//   - it reads and writes as the report SERVICE (serviceIdentity: the company
//     from the tenants catalog, least role), never as a role captured at start;
//   - before each consequential write it re-checks the PEOPLE in D1, now:
//     the user who started the report (still a member?) and, to publish, the
//     approver (still an admin?);
//   - every write names the status it expects (where status = 'running'), so
//     a step that is retried, or runs twice, changes nothing the second time.
//
// The logs say who acted and for whom: actor "service:sales-report", on behalf of the user.

const ACTOR = "service:sales-report";

/** A refusal the publish step can add: the approver lost the admin role. */
export type ReportRefusal = Refusal | "starter_removed" | "approver_not_admin" | "plan_ended";

const REFUSAL_REASON: Record<ReportRefusal, string> = {
  not_a_member: "The user who started this report is no longer a member of the company, so it was not built.",
  starter_removed: "The user who started this report is no longer a member of the company, so it was not published.",
  plan_ended: "The company's plan went down (for example, it was canceled) after this report started, so it was not finished. An admin can change the plan and start a new report.",
  approver_not_admin: "The approver is no longer an admin of the company, so the report was not published. Ask a current admin to approve a new report.",
  unknown_role: "The user who started this report no longer has a role this server knows, so it was not built.",
  no_company_in_token: "The report did not name a valid company and user, so it was not built.",
  company_not_set_up: "The company is not set up on this server, so the report was not built.",
};

export class CompanyNotFound extends Error {}

/** Runs `work` in the company's transaction, as the report service. */
async function asService<T>(authDb: D1Database, params: ReportParams, mode: "read" | "write", work: (tx: Tx) => Promise<T>): Promise<T> {
  const service = await serviceIdentity(authDb, params.envelope);
  // No catalog row: nothing can be read or recorded. Not worth retrying.
  if (!service) throw new CompanyNotFound(`Company ${params.envelope.orgId} is not in the tenants catalog.`);
  return forTenant(service, mode, work);
}

function logReport(params: ReportParams, event: string, details: Record<string, unknown> = {}): void {
  log.info(`sales report: ${event}`, {
    actor: ACTOR,
    onBehalfOf: params.envelope.userId,
    orgId: params.envelope.orgId,
    requestId: params.envelope.requestId,
    reportId: params.reportId,
    ...details,
  });
}

/** Is the user who started the report still a member of its company? Null if so, or why not. */
export async function starterRefusal(authDb: D1Database, params: ReportParams): Promise<ReportRefusal | null> {
  const resolved = await resolveTenant(authDb, params.envelope);
  return resolved.ok ? null : resolved.refusal;
}

/**
 * Step 20: has the company's plan gone down since this run started? Asked of
 * its CompanyUsage object, named from the company in the params (the
 * membership check has just confirmed the starter is still in it).
 */
export async function planRefusal(params: ReportParams, startedAt: number): Promise<"plan_ended" | null> {
  return (await companyUsage({ orgId: params.envelope.orgId }).planEndedSince(startedAt)) ? "plan_ended" : null;
}

/** Is this user, right now, an admin of the report's company? */
export async function isStillAdmin(authDb: D1Database, params: ReportParams, userId: string): Promise<boolean> {
  const resolved = await resolveTenant(authDb, { orgId: params.envelope.orgId, userId });
  return resolved.ok && resolved.tenant.role === "admin";
}

// ------------------------------------------------------------------ writes

/**
 * Counts the period's orders, so progress can say "page 2 of 4" and the
 * confirmation can state the size, then moves the report on:
 * queued -> running, or queued -> awaiting_confirmation when the user must
 * confirm the size first. Returns the counts (saved as the step's result).
 */
export async function countAndStart(authDb: D1Database, params: ReportParams): Promise<{ orders: number; pages: number }> {
  const counts = await asService(authDb, params, "write", async (tx) => {
    const counted = await countOrders(tx, params.period);
    await tx.queryForCompany(
      `update sales_reports
          set orders_total = $3, pages_total = $4,
              status = case when $5::boolean then 'awaiting_confirmation' else 'running' end,
              current_step = case when $5::boolean then 'waiting for the user to confirm the size' else 'reading orders' end
        where org_id = $1 and report_id = $2::uuid and status = 'queued'`,
      [params.reportId, counted.orders, counted.pages, params.askToConfirm],
    );
    return counted;
  });
  logReport(params, params.askToConfirm ? "awaiting confirmation" : "running", { period: periodLabel(params.period), ...counts });
  return counts;
}

/** awaiting_confirmation -> running, once the user confirmed. False if it was no longer waiting (cancelled meanwhile). */
export async function confirmReport(authDb: D1Database, params: ReportParams): Promise<boolean> {
  const rows = await asService(authDb, params, "write", (tx) =>
    tx.queryForCompany(
      `update sales_reports set status = 'running', current_step = 'reading orders'
        where org_id = $1 and report_id = $2::uuid and status = 'awaiting_confirmation'
        returning 1`,
      [params.reportId],
    ),
  );
  if (rows.length > 0) logReport(params, "confirmed, running");
  return rows.length > 0;
}

/** Every status a report can still be cancelled from. */
const UNFINISHED = ["queued", "running", "awaiting_confirmation", "awaiting_approval"];

/** Why a report waiting for confirmation was cancelled. */
export type CancelReason = "declined" | "no_answer" | "starter_removed" | "someone_else";

/** The words for each, written for the user and the model alike. */
export function cancelReason(why: CancelReason, params: ReportParams): string {
  const size = `${monthCount(params.period)}-month report (${periodLabel(params.period)})`;
  switch (why) {
    case "declined":
      return `The user chose not to build the ${size}, so nothing was built.`;
    case "no_answer":
      return `Nobody confirmed the ${size} within a day, so it was cancelled. Start it again to build it.`;
    case "starter_removed":
      return `The user who started the ${size} was removed from the company while it waited for confirmation, so it was cancelled.`;
    case "someone_else":
      return `The answer to the ${size} did not come from the user who started it, so it was cancelled.`;
  }
}

/** Any unfinished status -> cancelled, with the reason. True if this call cancelled it. */
export async function cancelReport(authDb: D1Database, params: ReportParams, reason: string): Promise<boolean> {
  const rows = await asService(authDb, params, "write", (tx) => cancelRow(tx, params.reportId, reason));
  if (rows.length > 0) logReport(params, "cancelled", { reason });
  return rows.length > 0;
}

/**
 * The one cancelling UPDATE, also used by tasks/cancel (as the user, not the
 * service). Only an unfinished report changes, so cancelling twice, or after
 * the report finished, changes nothing. `from` narrows which statuses it may
 * cancel from (tasks/cancel leaves a built report alone). Returns the rows it changed.
 */
export function cancelRow(tx: Tx, reportId: string, reason: string, from: readonly string[] = UNFINISHED) {
  return tx.queryForCompany(
    `update sales_reports set status = 'cancelled', reason = left($3, 500), finished_at = now(), current_step = null
      where org_id = $1 and report_id = $2::uuid and status = any($4::text[])
      returning 1`,
    [reportId, reason, from],
  );
}

/** Reads one page of orders and records that it was read. */
export async function readReportPage(authDb: D1Database, params: ReportParams, pageNo: number, after: PageCursor | null): Promise<Page> {
  return asService(authDb, params, "write", async (tx) => {
    const page = await readPage(tx, params.period, after);
    // greatest(): a page read twice (a retry) never moves the count backwards or past itself.
    await tx.queryForCompany(
      `update sales_reports set pages_done = greatest(pages_done, $3), current_step = $4
        where org_id = $1 and report_id = $2::uuid and status = 'running'`,
      [params.reportId, pageNo, `reading orders (page ${pageNo} done)`],
    );
    return page;
  });
}

/** running -> awaiting_approval, with the finished report. */
export async function saveReport(authDb: D1Database, params: ReportParams, report: SalesReport): Promise<void> {
  await asService(authDb, params, "write", (tx) =>
    tx.queryForCompany(
      `update sales_reports set status = 'awaiting_approval', report = $3::jsonb, current_step = 'waiting for an admin to approve'
        where org_id = $1 and report_id = $2::uuid and status = 'running'`,
      [params.reportId, JSON.stringify(report)],
    ),
  );
  logReport(params, "awaiting approval", { orders: report.orders, pages: report.pages });
}

/** awaiting_approval -> published. True if this call published it (false: it was already, or no longer can be). */
export async function publishReport(authDb: D1Database, params: ReportParams, approverId: string): Promise<boolean> {
  const rows = await asService(authDb, params, "write", (tx) =>
    tx.queryForCompany(
      `update sales_reports
          set status = 'published', approved_by = $3, published_at = now(), finished_at = now(), current_step = null
        where org_id = $1 and report_id = $2::uuid and status = 'awaiting_approval'
        returning 1`,
      [params.reportId, approverId],
    ),
  );
  if (rows.length > 0) logReport(params, "published", { approvedBy: approverId });
  return rows.length > 0;
}

/** The report's status now, or null if its row is gone. Lets a retried step see what its first attempt already did. */
export async function reportStatus(authDb: D1Database, params: ReportParams): Promise<string | null> {
  const rows = await asService(authDb, params, "read", (tx) =>
    tx.queryForCompany("select status from sales_reports where org_id = $1 and report_id = $2::uuid", [params.reportId]),
  );
  return rows[0] ? String(rows[0].status) : null;
}

/** Any unfinished status -> refused, with the reason. Writes nothing else. */
export async function refuseReport(authDb: D1Database, params: ReportParams, why: ReportRefusal): Promise<string> {
  const reason = REFUSAL_REASON[why];
  log.warn("sales report refused", { actor: ACTOR, onBehalfOf: params.envelope.userId, orgId: params.envelope.orgId, requestId: params.envelope.requestId, reportId: params.reportId, why });
  await finish(authDb, params, "refused", reason);
  return reason;
}

/** awaiting_approval -> expired: nobody approved in time. */
export async function expireReport(authDb: D1Database, params: ReportParams, after: string): Promise<string> {
  const reason = `No admin approved the report within ${after}, so it was not published. Start a new report to try again.`;
  logReport(params, "expired");
  await finish(authDb, params, "expired", reason);
  return reason;
}

/** Any unfinished status -> failed, with a reason the model can pass on. */
export async function failReport(authDb: D1Database, params: ReportParams, reason: string): Promise<void> {
  log.error("sales report failed", { actor: ACTOR, orgId: params.envelope.orgId, requestId: params.envelope.requestId, reportId: params.reportId, reason });
  await finish(authDb, params, "failed", reason);
}

async function finish(authDb: D1Database, params: ReportParams, status: "refused" | "expired" | "failed", reason: string): Promise<void> {
  await asService(authDb, params, "write", (tx) =>
    tx.queryForCompany(
      `update sales_reports set status = $3, reason = left($4, 500), finished_at = now(), current_step = null
        where org_id = $1 and report_id = $2::uuid and status in ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')`,
      [params.reportId, status, reason],
    ),
  );
}
