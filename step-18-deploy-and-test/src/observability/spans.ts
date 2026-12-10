import { tracing } from "cloudflare:workers";
import { describeForLog } from "../log";

// Custom trace spans (step 17). With traces on in wrangler.jsonc, Cloudflare
// already traces each request and its fetches, KV reads, Durable Object
// calls and queue handlers by itself. These spans add what it can't know:
// "this was one company's database transaction", "this sent 3 messages to the
// import queue", "this was step read-orders-page-2 of a sales report".
//
// withSpan uses tracing.enterSpan, which ends the span when the callback's
// promise settles, so a span can't be left open by an early return or a
// throw. Spans nest by async context: a database span inside a tool call
// shows up as its child.
//
// Attributes follow the same rule as logs (OBSERVABILITY.md): IDs, names,
// counts and outcomes only. Never SQL parameters, rows, arguments or tokens.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;
/** What work() may do with its span: add attributes it only knows at the end. */
export type SpanHandle = { setAttributes(attributes: SpanAttributes): unknown };
const NO_SPAN: SpanHandle = { setAttributes: () => undefined };

/**
 * A fixed SQL statement as a span attribute: whitespace collapsed, cut to 300
 * characters. Safe to record because the text is always a constant written in
 * this project; the VALUES travel separately as parameters and are never recorded.
 */
export function sqlSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat;
}

/** The attributes every span about one company's work carries. */
export function tenantAttributes(tenant: { orgId: string; requestId: string; tier?: string }): SpanAttributes {
  return { "stockroom.org_id": tenant.orgId, "stockroom.request_id": tenant.requestId, "stockroom.tier": tenant.tier };
}

/**
 * Runs `work` inside a span named `name`. A throw marks the span as an error
 * with the error's kind and code (never its full detail) and is rethrown
 * unchanged, so tracing never changes what the code does.
 */
export async function withSpan<T>(name: string, attributes: SpanAttributes, work: (span: SpanHandle) => Promise<T>): Promise<T> {
  // No tracing API (a test runtime without it): just do the work.
  if (typeof tracing?.enterSpan !== "function") return work(NO_SPAN);
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work(span);
    } catch (error) {
      const { name: kind, code } = describeForLog(error);
      span.recordException({ name: kind, code });
      span.setStatus({ code: "error", message: code ? `${kind} ${code}` : kind });
      throw error;
    }
  });
}
