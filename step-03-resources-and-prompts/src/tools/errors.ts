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
 * Runs a tool body and turns any unexpected failure (KV unavailable, a bug)
 * into a clear, recoverable error. The real error goes to the Worker's logs
 * (Workers Logs is on in wrangler.jsonc), never to the model, because raw
 * error text is internal detail the model can't act on.
 */
export async function withStorageErrors<T>(
  tool: string,
  retryAdvice: string,
  run: () => Promise<T>,
): Promise<T | ToolErrorResult> {
  try {
    return await run();
  } catch (error) {
    console.error(`${tool} failed`, error);
    return toolError(`The notes store didn't respond, so ${tool} could not finish. ${retryAdvice}`);
  }
}
