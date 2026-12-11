import { env } from "cloudflare:workers";
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { countOrders } from "../reports/aggregate";
import { CONFIRM_EVENT, type ConfirmationEvent } from "../reports/params";
import { CONFIRM_ABOVE_MONTHS, Month, monthCount, periodLabel, periodProblem, type ReportPeriod, yearPeriod } from "../reports/period";
import { cancelRow } from "../reports/records";
import { sendRunEvent, terminateRun } from "../reports/runs";
import { type ReportState, type ReportTaskResult, SalesReport } from "../schemas/sales-report";
import {
  clientCapabilitySummary,
  clientSupportsForms,
  clientSupportsTasks,
  createTaskResult,
  type DetailedTask,
  FormAnswer,
  type FormInputRequest,
  registerTasksExtension,
  type Task,
} from "../tasks/extension";
import { getTenant, type TenantContext } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { confirmLargeShare } from "../billing/share";
import { ConfirmationFields } from "../confirm/confirmation";
import { REPORT_COLUMNS, START_ANNOTATIONS, startedResult, startReport, stateText, toState } from "./sales-report";
import { log } from "../observability/log";

// generate_sales_report: the sales report as an MCP task (step 14).
//
// ONE ID FOR EVERYTHING. The task ID is the report_id, which is also the
// Workflow instance ID and the sales_reports row's key. So a task needs no
// table of its own and no memory: any copy of this stateless Worker answers
// tasks/get, tasks/update and tasks/cancel by reading that row in Neon (the
// source of truth, inside the caller's company), and reaches the Workflow run
// only for an ID it found there.
//
// TWO ANSWERS. A client that declared the Tasks extension on this request
// gets a task handle at once. Any other client gets exactly what
// start_sales_report returns, and follows the report with get_report_status.
// start_sales_report, get_report_status and approve_report are unchanged, and
// see the same reports, because the IDs are the same.
//
// A REPORT LONGER THAN A YEAR asks the user who started it to confirm its
// size first. Through Tasks: the task moves to input_required with a form
// (inputRequests), the Workflow waits (step.waitForEvent), and tasks/update
// sends the answer as an event. Without Tasks or forms: the plain two-call
// way, a first answer that states the size and a second call with
// confirmed: true once the user agreed.
//
// HOW A REPORT'S STATUS MAPS TO A TASK'S:
//   queued, running              -> working (statusMessage: "page 2 of 4")
//   awaiting_confirmation        -> input_required (the size question)
//   awaiting_approval, published -> completed (result: the whole saved report).
//                                   The task generates the report; publishing
//                                   it is an admin's separate decision
//                                   (approve_report), up to 7 days later.
//   refused, expired, failed     -> completed with isError: true and the
//                                   reason, which is what tools/call returns
//                                   for a tool that could not do its job
//   cancelled                    -> cancelled (statusMessage: why)
//   the run died without saying why -> failed (a JSON-RPC internal error)

/** How often a client should check a report still being built: a report takes a minute or more. */
const POLL_INTERVAL_MS = 5_000;

/** The key of the size question in inputRequests (and of its answer in tasks/update). */
const CONFIRM_KEY = "confirm-size";

/** Statuses tasks/cancel stops. A built report (awaiting_approval) is a completed task, which never changes. */
const CANCELLABLE = ["queued", "running", "awaiting_confirmation"] as const;

type OwnReport = { state: ReportState; report: SalesReport | null };

/** A report, only if THIS user started it. Tasks belong to whoever started them, so not even an admin reads another user's. */
async function ownReport(tenant: TenantContext, reportId: string): Promise<OwnReport | null> {
  // Not a UUID, so not one of ours: no need to ask the database (where the ::uuid cast would fail).
  if (!z.uuid().safeParse(reportId).success) return null;
  const [row] = await forTenant(tenant, "read", (tx) =>
    tx.queryForCompany(`select ${REPORT_COLUMNS} from sales_reports where org_id = $1 and report_id = $2::uuid and created_by = $3`, [
      reportId,
      tenant.userId,
    ]),
  );
  if (!row) return null;
  const report = row.report ? SalesReport.safeParse(row.report) : null;
  return { state: await toState(row, tenant), report: report?.success ? report.data : null };
}

/** The Workflows engine's statuses for a run that stopped without the Workflow recording why. */
const DEAD_RUN = ["errored", "terminated"];

const count = (n: number) => n.toLocaleString("en-US");

/** The size question, as an elicitation form. */
function confirmForm(state: ReportState): FormInputRequest {
  const months = monthCount(state);
  const orders = state.orders_total ?? 0;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months (${periodLabel(state)}), more than a year: ${count(orders)} orders, ` +
        `read in ${count(state.pages_total ?? 1)} page(s). Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: `Build the ${months}-month report`,
            description: `Read ${count(orders)} orders from ${state.from_month} to ${state.to_month} and build the report.`,
            default: false,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** Progress in words: the extension's only progress field is statusMessage. */
function progress(state: ReportState): string {
  if (state.status === "queued") return `The ${periodLabel(state)} report is queued.`;
  if (state.pages_total) {
    const percent = Math.min(100, Math.floor((state.pages_done / state.pages_total) * 100));
    return `Reading orders: page ${state.pages_done} of ${state.pages_total} (${percent}%).`;
  }
  return `Building the ${periodLabel(state)} report: ${state.current_step ?? "working"}.`;
}

/** A report as a task: see the mapping at the top of this file. */
export function reportAsTask({ state, report }: OwnReport): DetailedTask {
  const base: Omit<Task, "status"> = {
    taskId: state.report_id,
    createdAt: state.created_at,
    lastUpdatedAt: state.updated_at,
    // Reports are kept in Neon for good, so a task can always be read again.
    ttlMs: null,
  };
  const result = (isError: boolean): CallToolResult => {
    const structured: ReportTaskResult = { ...state, report };
    return { content: [{ type: "text", text: stateText(state) }], structuredContent: structured, ...(isError ? { isError: true } : {}) };
  };

  switch (state.status) {
    case "queued":
    case "running":
      if (state.run_status && DEAD_RUN.includes(state.run_status)) {
        return {
          ...base,
          status: "failed",
          statusMessage: "The report's background job stopped unexpectedly.",
          error: { code: ProtocolErrorCode.InternalError, message: "The report's background job stopped unexpectedly. Start a new report." },
        };
      }
      return { ...base, status: "working", statusMessage: progress(state), pollIntervalMs: POLL_INTERVAL_MS };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: `Waiting for you to confirm the size: ${count(state.orders_total ?? 0)} orders over ${monthCount(state)} months.`,
        inputRequests: { [CONFIRM_KEY]: confirmForm(state) },
        pollIntervalMs: POLL_INTERVAL_MS,
      };
    case "awaiting_approval":
      return { ...base, status: "completed", statusMessage: "Built. A company admin must approve it (approve_report) to publish it.", result: result(false) };
    case "published":
      return { ...base, status: "completed", statusMessage: "Built and published.", result: result(false) };
    case "refused":
    case "expired":
    case "failed":
      return { ...base, status: "completed", statusMessage: state.reason ?? `The report was ${state.status}.`, result: result(true) };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: state.reason ?? "The report was cancelled." };
  }
}

/** Runs a tasks/* handler body, turning a database failure into a clear JSON-RPC error. */
async function asTaskMethod<T>(method: string, tenant: TenantContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    log.error(`${method} failed`, { requestId: tenant.requestId, ...describeForLog(error) });
    throw new ProtocolError(ProtocolErrorCode.InternalError, `The sales database didn't respond. Call ${method} again in a moment.`);
  }
}

/** tasks/get: the report as a task, or null (one "not found" for every case) unless this user started it, in this company. */
async function getTask(taskId: string, ctx: ServerContext): Promise<DetailedTask | null> {
  const tenant = getTenant(ctx);
  return asTaskMethod("tasks/get", tenant, async () => {
    const own = await ownReport(tenant, taskId);
    return own ? reportAsTask(own) : null;
  });
}

/**
 * tasks/update: the user's answer to the size question, passed to the
 * waiting Workflow as an event.
 *
 * WHO MAY ANSWER. Only the user who started the report, in the company it
 * belongs to: ownReport finds it only for them (row-level security plus
 * created_by). That they are STILL a member was checked when this request
 * was let in (a removed user gets 403 before any MCP code runs), and the
 * Workflow checks again when the answer reaches it, since a removal can land
 * in between.
 */
async function updateTask(taskId: string, inputResponses: Record<string, unknown>, ctx: ServerContext): Promise<boolean> {
  const tenant = getTenant(ctx);
  return asTaskMethod("tasks/update", tenant, async () => {
    const own = await ownReport(tenant, taskId);
    if (!own) return false;
    // Not waiting for an answer (any more), or no answer to our question: nothing to do.
    if (own.state.status !== "awaiting_confirmation" || !(CONFIRM_KEY in inputResponses)) return true;

    const answer = FormAnswer.safeParse(inputResponses[CONFIRM_KEY]);
    if (!answer.success) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${CONFIRM_KEY} must be a form result: { action, content: { confirm } }.`);
    }
    // Only an explicit yes builds it. Declining, closing the form or "accept" with the box unticked all cancel it.
    const payload: ConfirmationEvent = {
      userId: tenant.userId,
      requestId: tenant.requestId,
      confirmed: answer.data.action === "accept" && answer.data.content?.confirm === true,
    };
    await sendRunEvent(taskId, CONFIRM_EVENT, payload);
    log.info("tasks/update: confirmation sent", { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, reportId: taskId, confirmed: payload.confirmed });
    return true;
  });
}

/**
 * tasks/cancel: marks the report cancelled, then terminates its Workflow run.
 * The row first, so even if terminating fails the report can't finish: every
 * Workflow write names the status it expects. A finished task is left as it
 * is, and cancelling twice changes nothing.
 */
async function cancelTask(taskId: string, ctx: ServerContext): Promise<boolean> {
  const tenant = getTenant(ctx);
  return asTaskMethod("tasks/cancel", tenant, async () => {
    const own = await ownReport(tenant, taskId);
    if (!own) return false;
    if (!(CANCELLABLE as readonly string[]).includes(own.state.status)) return true;

    const changed = await forTenant(tenant, "write", (tx) => cancelRow(tx, taskId, "Cancelled by the user who started it.", CANCELLABLE));
    if (changed.length === 0) return true; // It finished (or was cancelled) in the meantime.
    log.info("tasks/cancel: report cancelled", { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, reportId: taskId });
    try {
      await terminateRun(taskId);
    } catch (error) {
      // Already finished or gone: the row says cancelled either way.
      log.warn("tasks/cancel: the run could not be terminated", { reportId: taskId, ...describeForLog(error) });
    }
    return true;
  });
}

const GenerateInput = z.object({
  year: z.number().int().min(2000).max(2100).optional().describe("A whole calendar year, e.g. 2025. Give this OR from_month and to_month."),
  from_month: Month.optional().describe("The first month, YYYY-MM, for a report that isn't one calendar year."),
  to_month: Month.optional().describe("The last month (included), YYYY-MM. At most 36 months after from_month."),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      "Only after a first call answered needs_confirmation: true, AND the user said yes to that size. Never set it on your own.",
    ),
  // Step 20: for the two-call confirmation when a report is a large share of the plan.
  ...ConfirmationFields,
});

function periodFrom(input: z.infer<typeof GenerateInput>): ReportPeriod | string {
  if (input.year !== undefined && (input.from_month || input.to_month)) return "Give either year, or from_month and to_month, not both.";
  if (input.year !== undefined) return yearPeriod(input.year);
  if (input.from_month && input.to_month) return { from_month: input.from_month, to_month: input.to_month };
  return "Say which months to report on: year (e.g. 2025), or from_month and to_month (e.g. 2025-01 and 2026-06).";
}

function registerGenerateSalesReport(server: McpServer): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Builds a sales report for the user's company over a calendar year or a range of months (up to 36): totals, revenue " +
        "by month, and the top products and customers. It takes a minute or more. If your client supports MCP tasks, this " +
        "returns a task to follow, and the finished report is the task's result; a report longer than 12 months first asks " +
        "the user to confirm its size. Otherwise it answers at once with a report_id to follow with get_report_status, or, " +
        "for a report longer than 12 months, with needs_confirmation: ask the user, then call again with confirmed: true. " +
        "A built report must be approved by a company admin (approve_report) before it is published. If the user already " +
        "has a report for the same months in progress, that one is returned instead of starting another.",
      inputSchema: GenerateInput,
      // No outputSchema: the answer is a task (which has no structuredContent),
      // a question about the size, or start_sales_report's result, and the
      // SDK checks every non-error result against a declared output schema.
      annotations: START_ANNOTATIONS,
      // The TaskStatus widget follows the report (through get_report_status)
      // and shows the finished report, whichever way it was started.
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit("generate_sales_report", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      const period = periodFrom(input);
      if (typeof period === "string") return toolError(period);
      const problem = periodProblem(period);
      if (problem) return toolError(problem);

      const asTask = clientSupportsTasks(ctx);
      const long = monthCount(period) > CONFIRM_ABOVE_MONTHS;
      // The form needs a client that can show forms; any other asks in its plain answer.
      const askInTask = long && asTask && clientSupportsForms(ctx);
      // Which path this client gets, and why: shows in `wrangler tail` and Workers Logs.
      log.info("generate_sales_report: client capabilities", {
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: tenant.requestId,
        ...clientCapabilitySummary(ctx),
        months: monthCount(period),
        // In the order the code below decides it.
        path: long && !askInTask && !input.confirmed ? "plain, ask first" : askInTask ? "task, form in task" : asTask ? "task" : "plain",
      });

      return withStorageErrors("generate_sales_report", "No report was started; try again in a moment.", async () => {
        // Step 20: on Free and Pro one report is a large share of the month's
        // allowance, so the user confirms it first, told how much it uses.
        const gate = await confirmLargeShare(ctx, tenant, "generate_sales_report", input, { reports: 1 });
        if (gate) return gate;
        if (long && !askInTask && !input.confirmed) {
          const { orders } = await forTenant(tenant, "read", (tx) => countOrders(tx, period));
          const months = monthCount(period);
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Nothing was started yet. This report covers ${months} months (${periodLabel(period)}), more than a year: ` +
                  `${count(orders)} orders. Ask the user whether to build it. If they agree, call generate_sales_report again ` +
                  "with the same months and confirmed: true.",
              },
            ],
            structuredContent: { needs_confirmation: true, ...period, months, orders },
          };
        }

        const outcome = await startReport(tenant, period, { askToConfirm: askInTask });
        if (!outcome.ok) return outcome.error;
        if (!asTask) return startedResult(outcome.started);

        // The task exists durably before this answer: the row is in Neon and
        // the run is created. Read it back, so a report already in progress
        // (or already built) is described as it really is.
        const own = await ownReport(tenant, outcome.started.report_id);
        if (!own) throw new Error("the report just started is not readable");
        const { result: _result, error: _error, inputRequests: _questions, ...task } = reportAsTask(own) as DetailedTask & {
          result?: unknown;
          error?: unknown;
          inputRequests?: unknown;
        };
        // The SDK types a tool's answer as a CallToolResult; on the
        // 2026-07-28 protocol it passes a resultType "task" answer through
        // unchanged, which is the extension's CreateTaskResult.
        return createTaskResult(task) as unknown as CallToolResult;
      });
    },
  );
}

/** generate_sales_report and the Tasks extension that serves its tasks. */
export function registerSalesReportTask(server: McpServer): void {
  registerGenerateSalesReport(server);
  registerTasksExtension(server, { get: getTask, update: updateTask, cancel: cancelTask });
}
