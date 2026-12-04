import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so nothing here may
 * outlive the request: no shared server, counters or caches in module scope.
 * The notes live in the NOTES KV namespace, which every copy of the Worker
 * can read, never in memory.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.2.0",
  });

  // The factory isn't handed the Worker's env, so read the binding from
  // cloudflare:workers. Each tool gets the namespace passed in, so the tools
  // don't depend on where it comes from.
  const kv = env.NOTES;
  registerListNotes(server, kv);
  registerGetNote(server, kv);
  registerCreateNote(server, kv);
  registerDeleteNote(server, kv);

  return server;
}
