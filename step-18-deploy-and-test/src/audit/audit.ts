import { waitUntil } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { tenantAttributes, withSpan } from "../observability/spans";
import { getTenant, type TenantContext } from "../tenant/context";

// The audit log of tool calls (step 16, SECURITY.md R10).
//
// Every tool call is recorded once, by a wrapper around registerTool, so no
// tool can forget: who called (user and OAuth client), which tool, when, how
// it ended, how long it took, and the request ID that links it to the Worker's
// logs. Never argument VALUES or the result: they can hold personal data,
// notes, CSV text and confirmation tokens. Only the argument NAMES are kept.
//
// Two copies:
//   1. One structured JSON log line, written before the answer goes back
//      (message "tool call"), for `wrangler tail` and Workers Logs, with the
//      tool, user, company, duration, result and error type (step 17,
//      OBSERVABILITY.md). The call also runs inside a "tool <name>" trace
//      span, so its database, queue and workflow spans nest under it.
//   2. A row in the company's audit_log table (migration 0016), written with
//      waitUntil AFTER the answer, so auditing never slows a call down or
//      fails one. Row-level security keeps each company's rows its own; the
//      connector role can only insert and read them, never change or delete.

export type Outcome = "ok" | "error" | "refused" | "rate_limited" | "confirm_asked" | "task";

export type AuditEntry = {
  userId: string;
  clientId: string | null;
  tool: string;
  outcome: Outcome;
  durationMs: number;
  requestId: string;
  argNames: string[];
};

/**
 * Why a call didn't succeed, as a short fixed word you can filter on in
 * Workers Logs. null for a call that did what was asked (or asked first).
 * Told apart by the fixed words each kind of error message starts with.
 */
export type ErrorType =
  | "refused"
  | "rate_limited"
  | "invalid_input"
  | "storage_unavailable"
  | "not_configured"
  | "model_unavailable"
  | "tool_error"
  | "exception";

type ResultLike = { isError?: boolean; resultType?: string; content?: { type?: string; text?: string }[] };

/** How a tool call ended, from its result alone. Refusals and limits are told apart by the fixed words they start with. */
export function outcomeOf(result: unknown): Outcome {
  const r = (result ?? {}) as ResultLike;
  if (r.resultType === "input_required") return "confirm_asked";
  if (r.resultType === "task") return "task";
  if (!r.isError) return "ok";
  const text = r.content?.[0]?.text ?? "";
  if (text.startsWith("Rate limit reached (429)")) return "rate_limited";
  if (text.startsWith("Not done yet")) return "confirm_asked";
  if (text.startsWith("Forbidden (403)") || text.startsWith("Refused")) return "refused";
  return "error";
}

/** The error type of a finished call: from what it threw, or from its error result. */
export function errorTypeOf(outcome: Outcome, result: unknown, thrown: boolean): ErrorType | null {
  if (thrown) return "exception";
  if (outcome === "ok" || outcome === "task" || outcome === "confirm_asked") return null;
  if (outcome === "refused" || outcome === "rate_limited") return outcome;
  const text = (result as ResultLike | undefined)?.content?.[0]?.text ?? "";
  if (text.startsWith("Input validation error") || text.startsWith("Invalid ")) return "invalid_input";
  if (text.startsWith("The database didn't respond")) return "storage_unavailable";
  if (text.includes("isn't configured for it yet")) return "not_configured";
  if (/^The (search|embeddings) model didn't respond/.test(text)) return "model_unavailable";
  return "tool_error";
}

/** The names of the arguments given, sorted, at most 20: never their values. */
export function argNamesOf(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  return Object.keys(args)
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))
    .sort()
    .slice(0, 20);
}

/**
 * Wraps registerTool so every call is audited. Call it FIRST on a fresh
 * McpServer, before guardToolScopes: the first wrapper installed runs
 * outermost, so the audit also sees calls the scope guard refuses.
 */
export function auditToolCalls(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's registerTool is generic per tool; arguments pass through unchanged
  (server as { registerTool: (...args: any[]) => unknown }).registerTool = (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => {
    const audited = async (...args: unknown[]) => {
      const ctx = args[args.length - 1] as Parameters<typeof getTenant>[0] & { http?: { authInfo?: { clientId?: string } } };
      const started = Date.now();
      let outcome: Outcome = "error";
      let result: unknown;
      let thrown: unknown;
      let tenant: TenantContext | null = null;
      try {
        tenant = getTenant(ctx);
      } catch {
        // Reported by audit() below.
      }
      try {
        result = await withSpan(`tool ${name}`, { "mcp.tool.name": name, ...(tenant ? tenantAttributes(tenant) : {}) }, () => Promise.resolve(handler(...args)));
        outcome = outcomeOf(result);
        return result;
      } catch (error) {
        thrown = error;
        throw error;
      } finally {
        // In finally, so a call that threw is recorded too (as "error").
        audit(ctx, {
          tool: name,
          outcome,
          durationMs: Date.now() - started,
          argNames: args.length > 1 ? argNamesOf(args[0]) : [],
          errorType: errorTypeOf(outcome, result, thrown !== undefined),
          error: thrown === undefined ? undefined : describeForLog(thrown),
        });
      }
    };
    return register(name, config as never, audited as never);
  };
}

type CallSummary = Pick<AuditEntry, "tool" | "outcome" | "durationMs" | "argNames"> & {
  errorType: ErrorType | null;
  /** For a throw only: its kind, Postgres code and message (describeForLog), never the stack or detail. */
  error?: ReturnType<typeof describeForLog>;
};

function audit(ctx: Parameters<typeof getTenant>[0] & { http?: { authInfo?: { clientId?: string } } }, call: CallSummary): void {
  let tenant: TenantContext;
  try {
    tenant = getTenant(ctx);
  } catch {
    // No tenant means /mcp didn't run its checks: a bug. Still leave a trace.
    log.error("tool call without a tenant", { tool: call.tool, result: call.outcome, errorType: call.errorType });
    return;
  }
  const clientId = ctx.http?.authInfo?.clientId;
  const { errorType, error, ...recorded } = call;
  const entry: AuditEntry = {
    ...recorded,
    userId: tenant.userId,
    clientId: typeof clientId === "string" && clientId !== "unknown" ? clientId.slice(0, 200) : null,
    requestId: tenant.requestId,
  };
  // The tool-call log line. Field names are the ones OBSERVABILITY.md queries on.
  const level = errorType === "exception" || errorType === "storage_unavailable" || errorType === "not_configured" ? "error" : errorType ? "warn" : "info";
  log[level]("tool call", {
    tool: entry.tool,
    userId: entry.userId,
    orgId: tenant.orgId,
    role: tenant.role,
    tier: tenant.tier,
    clientId: entry.clientId,
    requestId: entry.requestId,
    durationMs: entry.durationMs,
    result: entry.outcome,
    errorType,
    error,
    argNames: entry.argNames,
  });
  waitUntil(recordAudit(tenant, entry));
}

/** Writes one audit row in the company's own database. Never throws: a failure is logged (the log line above is the other copy). */
export async function recordAudit(tenant: TenantContext, entry: AuditEntry): Promise<void> {
  try {
    await forTenant(tenant, "write", (tx) =>
      tx.queryForCompany(
        `insert into audit_log (org_id, user_id, client_id, tool, outcome, duration_ms, request_id, arg_names)
         values ($1, $2, $3, $4, $5, $6, $7, $8::text[])`,
        [entry.userId, entry.clientId, entry.tool, entry.outcome, entry.durationMs, entry.requestId, entry.argNames],
      ),
    );
  } catch (error) {
    log.error("audit: could not record a tool call", { orgId: tenant.orgId, tool: entry.tool, requestId: entry.requestId, ...describeForLog(error) });
  }
}
