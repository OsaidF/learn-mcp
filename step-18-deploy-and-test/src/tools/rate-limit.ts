import type { McpServer } from "@modelcontextprotocol/server";
import { describeForLog } from "../log";
import { CALL_LIMITS, type CallBucket, WRITE_LIMIT, WRITE_WINDOW_MS } from "../state/user-state";
import { userState } from "../state/user-state-stub";
import { getTenant } from "../tenant/context";
import { type ToolErrorResult, toolError } from "./errors";
import { log } from "../observability/log";

// The per-user write rate limit: at most 20 write-tool calls per user per
// minute, counted in the user's own UserState Durable Object (one per company
// and user, named from the verified token), so one user's burst never uses up
// a colleague's allowance, and the same user's limit in another company is
// separate.
//
// Every write tool (readOnlyHint: false) calls checkWriteLimit FIRST, before
// its role check, its input checks or any database work:
//
//   const limited = await checkWriteLimit("create_order", ctx);
//   if (limited) return limited;
//
// Read-only tools never call it, so they keep working while a user waits out
// the write limit. They have their own limits (step 16, limitReadTools below).

const WINDOW_SECONDS = WRITE_WINDOW_MS / 1000;

/**
 * Counts this call against the caller's write limit. Returns null if the call
 * may go ahead, or the error result to return straight away if it may not.
 *
 * If the limit can't be checked (the object didn't answer), the call is
 * refused too, and nothing is done: a write tool never runs unchecked. The
 * model is told to try again in a moment, as for a database that didn't answer.
 */
export async function checkWriteLimit(
  tool: string,
  ctx: Parameters<typeof getTenant>[0],
): Promise<ToolErrorResult | null> {
  const tenant = getTenant(ctx);
  let check;
  try {
    check = await userState(tenant).checkWriteLimit(Date.now());
  } catch (error) {
    log.error(`${tool}: the write rate limit could not be checked`, describeForLog(error));
    return toolError(`${tool} couldn't check the user's rate limit just now, so nothing was done. Try again in a moment.`);
  }
  if (check.allowed) return null;

  // Recoverable: it says what happened, that nothing was done, exactly when to
  // retry, and what not to do meanwhile.
  log.warn(`${tool}: write rate limit reached`, { requestId: tenant.requestId, retryAfterSeconds: check.retryAfterSeconds });
  const seconds = check.retryAfterSeconds;
  return toolError(
    `Rate limit reached (429): each user can make at most ${WRITE_LIMIT} changes per ${WINDOW_SECONDS} seconds, ` +
      `and this user has made ${WRITE_LIMIT} in the last ${WINDOW_SECONDS}. ${tool} did nothing. ` +
      `Try again in ${seconds} second${seconds === 1 ? "" : "s"}, and call it once then, not repeatedly. ` +
      "Read-only tools still work meanwhile. Tell the user if they are waiting on this change.",
  );
}

// --- Step 16: limits on reads -------------------------------------------------------
//
// Reads were unmetered, and two of them (search_sales_policy, find_products)
// call Workers AI on every call, which costs money (SECURITY.md R8). Each
// user now has, in their own UserState object, beside the write limit:
//   read     CALL_LIMITS.read per minute, for every read-only tool
//   search   CALL_LIMITS.search per minute, for the embedding tools, on top
// And /mcp counts every request (src/auth/identity.ts), the backstop for
// resources, skills, tasks and events/poll, which aren't tools.

/** The read-only tools that embed the caller's text with Workers AI on every call. */
export const SEARCH_TOOLS = new Set(["search_sales_policy", "find_products"]);

/**
 * Counts one call in a bucket. Null to go ahead, or the reply to return.
 * failClosed: refuse when the count can't be checked (for calls that cost
 * money); otherwise let it through and log, so a hiccup never blocks a read.
 */
export async function checkCallLimit(
  bucket: CallBucket,
  tool: string,
  tenant: ReturnType<typeof getTenant>,
  failClosed: boolean,
): Promise<{ retryAfterSeconds: number } | "unchecked" | null> {
  try {
    const check = await userState(tenant).checkCallLimit(bucket, Date.now());
    if (check.allowed) return null;
    log.warn(`${tool}: ${bucket} rate limit reached`, { requestId: tenant.requestId, retryAfterSeconds: check.retryAfterSeconds });
    return { retryAfterSeconds: check.retryAfterSeconds };
  } catch (error) {
    log.error(`${tool}: the ${bucket} rate limit could not be checked`, describeForLog(error));
    return failClosed ? "unchecked" : null;
  }
}

function limitMessage(tool: string, bucket: CallBucket, retryAfterSeconds: number): string {
  const { limit, windowMs } = CALL_LIMITS[bucket];
  const what = bucket === "search" ? "searches" : "look-ups";
  return (
    `Rate limit reached (429): each user can make at most ${limit} ${what} per ${windowMs / 1000} seconds. ${tool} did nothing. ` +
    `Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}, and call it once then, not repeatedly. ` +
    "Use the results you already have meanwhile."
  );
}

/**
 * Wraps registerTool (like guardToolScopes) so every read-only tool counts
 * against the user's read limit, and the embedding tools against the search
 * limit too. Install it AFTER guardToolScopes: a call without the scope is
 * refused before it counts.
 */
export function limitReadTools(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's registerTool is generic per tool; arguments pass through unchanged
  (server as { registerTool: (...args: any[]) => unknown }).registerTool = (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => {
    const readOnly = (config as { annotations?: { readOnlyHint?: boolean } } | undefined)?.annotations?.readOnlyHint === true;
    if (!readOnly) return register(name, config as never, handler as never); // write tools call checkWriteLimit themselves
    const limited = async (...args: unknown[]) => {
      const tenant = getTenant(args[args.length - 1] as Parameters<typeof getTenant>[0]);
      const buckets: CallBucket[] = SEARCH_TOOLS.has(name) ? ["read", "search"] : ["read"];
      for (const bucket of buckets) {
        const refused = await checkCallLimit(bucket, name, tenant, bucket === "search");
        if (refused === "unchecked") return toolError(`${name} couldn't check the user's rate limit just now, so nothing was done. Try again in a moment.`);
        if (refused) return toolError(limitMessage(name, bucket, refused.retryAfterSeconds));
      }
      return handler(...args);
    };
    return register(name, config as never, limited as never);
  };
}
