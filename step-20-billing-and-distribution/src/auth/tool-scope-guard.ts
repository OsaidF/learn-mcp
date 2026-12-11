import type { McpServer } from "@modelcontextprotocol/server";
import { toolError } from "../tools/errors";
import { hasScope, missingScopeMessage, scopeForTool, scopesOf } from "./scopes";

/**
 * The second guard for tool scopes (the first is /mcp's 403 in
 * src/auth/identity.ts). Call it on a fresh McpServer BEFORE registering any
 * tool: from then on every registerTool (and registerAppTool, which calls it)
 * wraps the tool's handler so it first checks the connection's scopes.
 *
 * Why both: /mcp's check runs on the raw request, before the MCP SDK. This one
 * runs on exactly the tool the SDK is about to call, so if the two ever
 * disagree (a renamed tool, a request shape /mcp didn't expect), the tool
 * still refuses. A tool with no entry in TOOL_SCOPES can't be registered at
 * all, so forgetting to give a new tool a scope fails at startup, not in use.
 */
export function guardToolScopes(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // The SDK's registerTool is generic over each tool's schemas; the wrapper
  // passes every argument through unchanged, so a loose type is safe here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
  (server as { registerTool: (...args: any[]) => unknown }).registerTool = (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => {
    const needed = scopeForTool(name);
    if (!needed) throw new Error(`Tool ${name} has no scope in TOOL_SCOPES (src/auth/scopes.ts). Add one before registering it.`);
    const guarded = async (...args: unknown[]) => {
      // The SDK passes (args, ctx), or (ctx) for a tool without input: ctx is last.
      const ctx = args[args.length - 1] as Parameters<typeof scopesOf>[0];
      if (!hasScope(scopesOf(ctx), needed)) return toolError(missingScopeMessage(needed, name));
      return handler(...args);
    };
    return register(name, config as never, guarded as never);
  };
}
