import { z } from "zod";
import { TenantEnvelope } from "../tenant/names";
import { ReportPeriod } from "./period";

// What a SalesReportWorkflow run is given, and the approval event it waits for.
//
// The params carry the tenant envelope (who asked, for which company) and NO
// role: the Workflow may run for days, so it re-checks the user's current
// membership and role in D1 before each write instead of trusting a role
// captured when the run began. Versioned, so a run started before a deploy can
// be recognised if the shape changes later. (v2, step 14: a period of months
// instead of a year, and whether to ask the user to confirm the size first.
// Step 14 has its own Workflow, so no v1 run ever reaches this code.)

export const ReportParams = z.object({
  v: z.literal(2),
  envelope: TenantEnvelope,
  /** The sales_reports row this run builds. Also the Workflow instance ID, and the MCP task ID. */
  reportId: z.uuid(),
  period: ReportPeriod,
  /** Wait for the user's answer (CONFIRM_EVENT) before reading any orders. */
  askToConfirm: z.boolean(),
});
export type ReportParams = z.infer<typeof ReportParams>;

/**
 * The event type approve_report sends and the publish step waits for. Letters,
 * digits, "-" and "_" only: Workflows refuses an event type with a ".".
 */
export const APPROVAL_EVENT = "report-approval";

/** How long a built report waits for an admin before it expires. A paused run uses no CPU meanwhile. */
export const APPROVAL_TIMEOUT = "7 days";

/**
 * The approval event's payload: WHO approved, from their verified token. The
 * publish step checks it with this schema (a type parameter checks nothing at
 * run time) and then re-checks in D1 that this user is still an admin.
 */
export const ApprovalEvent = z.object({
  approverId: TenantEnvelope.shape.userId,
  requestId: z.uuid(),
});
export type ApprovalEvent = z.infer<typeof ApprovalEvent>;

/**
 * The event tasks/update sends when the user answers the size question, and
 * the Workflow's wait-for-confirmation step waits for. The step re-checks, in
 * D1, that the starter is STILL a member before it builds anything.
 */
export const CONFIRM_EVENT = "report-confirmation";

/** How long a report waits for the user's answer before it is cancelled. */
export const CONFIRM_TIMEOUT = "1 day";

/** The answer: WHO answered (from their verified token) and whether they want the report built. */
export const ConfirmationEvent = z.object({
  userId: TenantEnvelope.shape.userId,
  requestId: z.uuid(),
  confirmed: z.boolean(),
});
export type ConfirmationEvent = z.infer<typeof ConfirmationEvent>;
