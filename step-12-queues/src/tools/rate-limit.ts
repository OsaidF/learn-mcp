import { describeForLog } from "../log";
import { WRITE_LIMIT, WRITE_WINDOW_MS } from "../state/user-state";
import { userState } from "../state/user-state-stub";
import { getTenant } from "../tenant/context";
import { type ToolErrorResult, toolError } from "./errors";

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
// Read-only tools never call it: looking things up costs nothing worth
// limiting here and must keep working while a user waits out the limit.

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
    console.error(`${tool}: the write rate limit could not be checked`, describeForLog(error));
    return toolError(`${tool} couldn't check the user's rate limit just now, so nothing was done. Try again in a moment.`);
  }
  if (check.allowed) return null;

  // Recoverable: it says what happened, that nothing was done, exactly when to
  // retry, and what not to do meanwhile.
  console.warn(`${tool}: write rate limit reached`, { requestId: tenant.requestId, retryAfterSeconds: check.retryAfterSeconds });
  const seconds = check.retryAfterSeconds;
  return toolError(
    `Rate limit reached (429): each user can make at most ${WRITE_LIMIT} changes per ${WINDOW_SECONDS} seconds, ` +
      `and this user has made ${WRITE_LIMIT} in the last ${WINDOW_SECONDS}. ${tool} did nothing. ` +
      `Try again in ${seconds} second${seconds === 1 ? "" : "s"}, and call it once then, not repeatedly. ` +
      "Read-only tools still work meanwhile. Tell the user if they are waiting on this change.",
  );
}
