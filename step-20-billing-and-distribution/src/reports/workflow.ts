import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { withSpan } from "../observability/spans";
import { buildReport, MAX_PAGES, type Page, PAGE_SIZE, type PageCursor, type PageTotals } from "./aggregate";
import { APPROVAL_EVENT, APPROVAL_TIMEOUT, ApprovalEvent, CONFIRM_EVENT, CONFIRM_TIMEOUT, ConfirmationEvent, ReportParams } from "./params";
import * as records from "./records";

// generate_sales_report: the sales report, as a Cloudflare Workflow.
//
// DURABLE EXECUTION. run() is ordinary code, split into named steps. When a
// step finishes, Workflows saves what it returned. If the Worker crashes, is
// redeployed or the run sleeps, run() starts again from the top, and every
// step that already finished hands back its saved result instead of running
// again, so the run carries on where it stopped. That is why nothing here
// keeps state outside a step: `pages` below is rebuilt from saved results.
//
//   check-starter          is the user who started it still a member?
//                          count the period's orders (for progress)     queued -> running (or -> awaiting_confirmation)
//   wait-for-confirmation  only for a report longer than a year: paused until the user answers through
//                          tasks/update, or a day passes
//   check-confirmation     the answer is the starter's, they said yes, and they are STILL a member?
//                                                                        awaiting_confirmation -> running (else -> cancelled)
//   read-orders-page-1..n  a page of orders, added up in SQL             saves the page's totals (a few KB)
//   compute-report         merge the pages                               saves the report (a few KB)
//   save-report            starter still a member? save it               running -> awaiting_approval
//   wait-for-approval      paused, no CPU, until approve_report or 7 days
//   publish-report         approver still an admin, starter still a member? publish, else refuse
//
// CANCELLING. tasks/cancel marks the row cancelled, then terminates the run.
// Every write here names the status it expects, so a step that was already
// running when the row was cancelled changes nothing.
//
// RETRIES. A step that throws is run again (STEP below), so every step must
// be safe to run twice: reads change nothing, and every write names the status
// it expects (where status = 'running'), so a second run finds nothing to do.
//
// Step names are the keys results are saved under, so they never contain
// anything that changes between runs (no times, no random IDs).

/** For every step: 5 retries, 10 s then 20, 40, 80, 160 s apart (a database waking up gets time), 2 minutes per try. */
const STEP: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

/** How a run ends, when it ends normally. Also visible in the dashboard as the instance's output. */
export type ReportOutcome = { outcome: "published" | "refused" | "expired" | "cancelled"; reason: string | null };

/** A report too big for one run: failed on purpose, with a reason, before it uses up the plan's step allowance. */
class ReportTooLarge extends Error {}

/** Turns "the company is not in the catalog" into an error that is NOT retried: it would fail the same way every time. */
async function once<T>(stepName: string, params: ReportParams, work: () => Promise<T>): Promise<T> {
  // Each try of a step is one "workflow.step" trace span (step 17). A retried
  // step shows up as several spans with the same workflow.step name, which is
  // how you spot a flaky database in a trace.
  const attributes = {
    "workflow.name": "sales-report",
    "workflow.instance_id": params.reportId,
    "workflow.step": stepName,
    "stockroom.org_id": params.envelope.orgId,
    "stockroom.request_id": params.envelope.requestId,
  };
  return withSpan("workflow.step", attributes, async () => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof records.CompanyNotFound) throw new NonRetryableError(error.message, "CompanyNotFound");
      throw error;
    }
  });
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // A type parameter checks nothing at run time: parse the params for real.
    const parsed = ReportParams.safeParse(event.payload);
    if (!parsed.success || parsed.data.reportId !== event.instanceId) {
      // Only start_sales_report creates runs, so this is a bug, not bad luck. No row to update.
      throw new NonRetryableError("This run's params are not a sales report request for this instance.");
    }
    const params = parsed.data;

    try {
      // When the run was created: a plan that went down after this stops the run (step 20).
      return await this.build(params, step, event.timestamp.getTime());
    } catch (error) {
      // A step that used up its retries, or a non-retryable error. Record it,
      // so sales_reports never says "running" forever, then fail the run so
      // the dashboard shows it as errored too.
      log.error("sales report: run failed", { reportId: params.reportId, requestId: params.envelope.requestId, ...describeForLog(error) });
      const reason =
        error instanceof ReportTooLarge
          ? error.message
          : "The report could not be built because the sales database kept failing, even after several tries. Start a new report in a few minutes.";
      await step.do("record-failure", STEP, async () => {
        try {
          await records.failReport(this.env.AUTH_DB, params, reason);
        } catch (recordError) {
          if (!(recordError instanceof records.CompanyNotFound)) throw recordError;
        }
        return true;
      });
      throw error;
    }
  }

  /** Waits for the user's answer to the size question, and decides whether to go on. */
  private async confirmation(params: ReportParams, step: WorkflowStep): Promise<{ ok: boolean; reason: string | null }> {
    const authDb = this.env.AUTH_DB;
    let answer: ConfirmationEvent | null;
    try {
      const event = await step.waitForEvent<ConfirmationEvent>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
      // Malformed: treated like no answer at all (cancelled), never like a yes.
      answer = ConfirmationEvent.safeParse(event.payload).data ?? null;
    } catch {
      answer = null; // waitForEvent throws when the timeout passes.
    }

    // Authority at run time: the answer arrives up to a day later, and the
    // user may have been removed since. Checked in D1 NOW, in a step, so a
    // replay reuses the decision instead of checking again.
    return step.do("check-confirmation", STEP, () =>
      once("check-confirmation", params, async () => {
        let why: records.CancelReason | null = null;
        if (await records.starterRefusal(authDb, params)) why = "starter_removed";
        else if (!answer) why = "no_answer";
        else if (answer.userId !== params.envelope.userId) why = "someone_else";
        else if (!answer.confirmed) why = "declined";

        if (why) {
          const reason = records.cancelReason(why, params);
          await records.cancelReport(authDb, params, reason);
          return { ok: false, reason };
        }
        // False when the user cancelled the task meanwhile: then stop here too.
        if (!(await records.confirmReport(authDb, params))) return { ok: false, reason: "The report was cancelled before it was confirmed." };
        return { ok: true, reason: null };
      }),
    );
  }

  private async build(params: ReportParams, step: WorkflowStep, startedAt: number): Promise<ReportOutcome> {
    const authDb = this.env.AUTH_DB;

    // 1. Authority at run time: the starter must STILL be a member, checked in
    //    D1 now. The params say who asked; they never prove they still may.
    //    Then count the orders, so progress can say "page 2 of 4" and the
    //    confirmation question can state the size.
    const starter = await step.do("check-starter", STEP, () =>
      once("check-starter", params, async () => {
        const refusal = (await records.starterRefusal(authDb, params)) ?? (await records.planRefusal(params, startedAt));
        if (refusal) return { ok: false, reason: await records.refuseReport(authDb, params, refusal) };
        await records.countAndStart(authDb, params);
        return { ok: true, reason: null };
      }),
    );
    if (!starter.ok) return { outcome: "refused", reason: starter.reason };

    // 1b. More than a year of orders: build nothing until the user confirms.
    //     tasks/update sends their answer as an event; until it comes the run
    //     is paused, using no CPU.
    if (params.askToConfirm) {
      const answer = await this.confirmation(params, step);
      if (!answer.ok) return { outcome: "cancelled", reason: answer.reason };
    }

    // 2. The period's orders, a page at a time. Each page is its own step, so a
    //    failure on page 3 retries page 3 only, and pages 1 and 2 are never
    //    read again. `after` comes from the previous page's SAVED result, so it
    //    is the same on every replay, and so is each step's name.
    const pages: PageTotals[] = [];
    let after: PageCursor | null = null;
    for (let pageNo = 1; ; pageNo++) {
      if (pageNo > MAX_PAGES) {
        throw new ReportTooLarge(
          `The period has more than ${(MAX_PAGES * PAGE_SIZE).toLocaleString("en-US")} orders, more than one report can read. ` +
            "Nothing was published. Tell the server's operator.",
        );
      }
      const cursor: PageCursor | null = after;
      const page: Page = await step.do<Page>(`read-orders-page-${pageNo}`, STEP, () =>
        once(`read-orders-page-${pageNo}`, params, () => records.readReportPage(authDb, params, pageNo, cursor)),
      );
      pages.push(page.totals);
      if (!page.next) break;
      after = page.next;
    }

    // 3. Merge the pages. Pure, but still a step, so the report is saved once
    //    and never recomputed on a replay.
    const report = await step.do("compute-report", STEP, async () => buildReport(params.period, pages));

    // 4. Save it for approval, if the starter is still a member.
    const saved = await step.do("save-report", STEP, () =>
      once("save-report", params, async () => {
        const refusal = (await records.starterRefusal(authDb, params)) ?? (await records.planRefusal(params, startedAt));
        if (refusal) return { ok: false, reason: await records.refuseReport(authDb, params, refusal) };
        await records.saveReport(authDb, params, report);
        return { ok: true, reason: null };
      }),
    );
    if (!saved.ok) return { outcome: "refused", reason: saved.reason };

    // 5. Wait for an admin. The run is paused here, using no CPU and costing
    //    nothing, until approve_report sends the event or the timeout passes.
    //    On timeout waitForEvent THROWS: caught here, the report expires.
    let approval: Awaited<ReturnType<typeof step.waitForEvent<ApprovalEvent>>>;
    try {
      approval = await step.waitForEvent<ApprovalEvent>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      const reason = await step.do("expire-report", STEP, () => once("expire-report", params, () => records.expireReport(authDb, params, APPROVAL_TIMEOUT)));
      return { outcome: "expired", reason };
    }
    const { approverId } = ApprovalEvent.parse(approval.payload);

    // 6. Publish. Authority at run time again: the approver may have been
    //    demoted, or the starter removed, since the event was sent.
    return step.do("publish-report", STEP, () =>
      once("publish-report", params, async (): Promise<ReportOutcome> => {
        // A retry after an earlier try already published: say so, change nothing.
        if ((await records.reportStatus(authDb, params)) === "published") return { outcome: "published", reason: null };
        if (await records.starterRefusal(authDb, params)) {
          return { outcome: "refused", reason: await records.refuseReport(authDb, params, "starter_removed") };
        }
        // Step 20: and the company must still have the plan it started this report on.
        if (await records.planRefusal(params, startedAt)) {
          return { outcome: "refused", reason: await records.refuseReport(authDb, params, "plan_ended") };
        }
        if (!(await records.isStillAdmin(authDb, params, approverId))) {
          return { outcome: "refused", reason: await records.refuseReport(authDb, params, "approver_not_admin") };
        }
        await records.publishReport(authDb, params, approverId);
        return { outcome: "published", reason: null };
      }),
    );
  }
}
