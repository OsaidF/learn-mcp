import { z } from "zod";
import { TenantEnvelope } from "../tenant/names";

// What a SalesReportWorkflow run is given, and the approval event it waits for.
//
// The params carry the tenant envelope (who asked, for which company) and NO
// role: the Workflow may run for days, so it re-checks the user's current
// membership and role in D1 before each write instead of trusting a role
// captured when the run began. Versioned, so a run started before a deploy can
// be recognised if the shape changes later.

export const ReportParams = z.object({
  v: z.literal(1),
  envelope: TenantEnvelope,
  /** The sales_reports row this run builds. Also the Workflow instance ID. */
  reportId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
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
