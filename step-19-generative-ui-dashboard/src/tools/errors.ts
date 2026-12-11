import { DatabaseNotConfigured } from "../db/tenant";
import { describeForLog } from "../log";
import { TenantRoutingError } from "../tenant/router";
import { log } from "../observability/log";

// Tool errors are results, not exceptions. A result with isError: true goes
// back to the model as part of the conversation, so it can read what went
// wrong and try something else. A thrown exception gives it nothing useful.
//
// Every message says two things: what went wrong, and what to do next.

export type ToolErrorResult = {
  isError: true;
  content: [{ type: "text"; text: string }];
};

export function toolError(text: string): ToolErrorResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Runs a tool body and turns any unexpected failure (a database that doesn't
 * answer, a bug) into a clear, recoverable error. The real error goes to the
 * Worker's logs (Workers Logs is on in wrangler.jsonc), never to the model,
 * because raw error text is internal detail the model can't act on and may
 * reveal how the database is built.
 */
export async function withStorageErrors<T>(
  tool: string,
  retryAdvice: string,
  run: () => Promise<T>,
): Promise<T | ToolErrorResult> {
  try {
    return await run();
  } catch (error) {
    log.error(`${tool} failed`, describeForLog(error));
    if (error instanceof DatabaseNotConfigured || error instanceof TenantRoutingError) {
      return toolError(`${tool} can't reach this company's sales database because this server isn't configured for it yet. Tell the user to contact the server's operator.`);
    }
    return toolError(`The database didn't respond, so ${tool} could not finish. ${retryAdvice}`);
  }
}

/**
 * The refusal an admin-only tool gives a member. The caller is still a member
 * (membership let the call reach the tool); their CURRENT role (read from D1 on
 * this request) doesn't allow this action. A result, not an exception, so the
 * model can tell the user what to do next.
 */
export function adminOnly(action: string): ToolErrorResult {
  return toolError(
    `Forbidden (403): only company admins can ${action}, and your role in this company is member. ` +
      "Tell the user to ask one of their company's admins.",
  );
}
