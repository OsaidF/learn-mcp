import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { NoteChanges } from "./notes/changes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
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
 *
 * The same notes are reachable through all three MCP primitives:
 * - tools, which the model chooses to call (list, get, create, delete);
 * - resources, which the app or user chooses to attach (note://{id});
 * - a prompt, which the user chooses to run (summarize_notes).
 */
export function createServer(changes: NoteChanges): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.3.0",
  });

  // The factory isn't handed the Worker's env, so read the binding from
  // cloudflare:workers. Each tool gets the namespace passed in, so the tools
  // don't depend on where it comes from.
  const kv = env.NOTES;
  registerListNotes(server, kv);
  registerGetNote(server, kv);
  registerCreateNote(server, kv, changes);
  registerDeleteNote(server, kv, changes);

  registerNoteResources(server, kv);
  registerSummarizeNotes(server);

  return server;
}
