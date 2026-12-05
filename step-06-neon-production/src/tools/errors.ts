import { DatabaseNotConfigured } from "../db/tenant";
import { describeForLog } from "../log";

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
    console.error(`${tool} failed`, describeForLog(error));
    if (error instanceof DatabaseNotConfigured) {
      return toolError(`${tool} can't reach the sales database because this server isn't configured with one yet. Tell the user to contact the server's operator.`);
    }
    return toolError(`The database didn't respond, so ${tool} could not finish. ${retryAdvice}`);
  }
}
