import { env } from "cloudflare:workers";
import { withSpan } from "../observability/spans";
import type { ReportParams } from "./params";

// Every call the tools make to the sales-report Workflow goes through here, so
// each one is a "workflow.<operation>" trace span (step 17) carrying the run's
// ID. In a trace of approve_report you then see the tool span, its database
// transaction, and the workflow.send_event span that woke the run up.

const attributes = (operation: string, instanceId: string, extra: Record<string, string> = {}) => ({
  "workflow.name": "sales-report",
  "workflow.operation": operation,
  "workflow.instance_id": instanceId,
  ...extra,
});

/** Starts a run whose ID is the report ID. */
export function createRun(params: ReportParams): Promise<void> {
  return withSpan("workflow.create", attributes("create", params.reportId, { "stockroom.org_id": params.envelope.orgId, "stockroom.request_id": params.envelope.requestId }), async () => {
    await env.SALES_REPORT.create({ id: params.reportId, params });
  });
}

/** What the Workflows engine says about a run. Throws when it no longer has it. */
export function runStatus(instanceId: string): Promise<InstanceStatus> {
  return withSpan("workflow.status", attributes("status", instanceId), async (span) => {
    const status = await (await env.SALES_REPORT.get(instanceId)).status();
    span.setAttributes({ "workflow.status": status.status });
    return status;
  });
}

/** Wakes a run waiting in step.waitForEvent. The payload is never recorded on the span. */
export function sendRunEvent(instanceId: string, type: string, payload: unknown): Promise<void> {
  return withSpan("workflow.send_event", attributes("send_event", instanceId, { "workflow.event_type": type }), async () => {
    await (await env.SALES_REPORT.get(instanceId)).sendEvent({ type, payload });
  });
}

/** Stops a run (tasks/cancel). */
export function terminateRun(instanceId: string): Promise<void> {
  return withSpan("workflow.terminate", attributes("terminate", instanceId), async () => {
    await (await env.SALES_REPORT.get(instanceId)).terminate();
  });
}
