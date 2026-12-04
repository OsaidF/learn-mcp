import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { NoteChanges } from "./notes/changes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerWhoami } from "./tools/whoami";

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
 *
 * Every request reaching this factory has already passed the token check in
 * src/auth/identity.ts, so each handler knows who is calling.
 */
export function createServer(changes: NoteChanges): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "0.4.0",
    },
    {
      // The resource list is each user's own notes, so no shared cache may
      // hand one user's list to another. (This is also the SDK's default;
      // saying it here keeps the decision visible.)
      cacheHints: { "resources/list": { cacheScope: "private", ttlMs: 0 } },
    },
  );

  // The factory isn't handed the Worker's env, so read the binding from
  // cloudflare:workers. Each tool gets the namespace passed in, so the tools
  // don't depend on where it comes from.
  //
  // Every handler reads the verified caller with getCaller(ctx) (from
  // src/auth/caller.ts) and passes it to the notes store, which puts the
  // company and user in every KV key. No tool takes a user or company ID.
  const kv = env.NOTES;
  registerListNotes(server, kv);
  registerGetNote(server, kv);
  registerCreateNote(server, kv, changes);
  registerDeleteNote(server, kv, changes);
  registerWhoami(server, env.AUTH_DB);
  // Admins only: the handler checks the caller's current role.
  registerListCompanyMembers(server, env.AUTH_DB);

  registerNoteResources(server, kv);
  registerSummarizeNotes(server);

  return server;
}
