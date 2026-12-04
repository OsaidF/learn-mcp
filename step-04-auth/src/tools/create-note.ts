import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { newNoteId, Note, NoteBody, NoteCategory, NoteCustomer, NoteTitle, putNote } from "../notes/store";
import type { NoteChanges } from "../notes/changes";
import { getCaller } from "../auth/caller";
import { withStorageErrors } from "./errors";

// The model supplies only what the user said. The server sets the ID and the
// time, so they can't be invented or mistyped.
const CreateNoteInput = z.object({
  title: NoteTitle.describe("A short headline, at most 100 characters, for example \"Call with Ali at Karachi Foods\"."),
  body: NoteBody.describe("The full text of the note, at most 2,000 characters, in the user's words."),
  category: NoteCategory.default("general"),
  customer: NoteCustomer.optional().describe(
    "The customer company the note is about, at most 80 characters, for example \"Karachi Foods\". Leave it out if none was mentioned.",
  ),
});

export function registerCreateNote(server: McpServer, kv: KVNamespace, changes: NoteChanges): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new sales note and return it with its new ID. " +
        "Use this when the user asks to write down, save, log or remember something, such as a call, a meeting or a follow-up. " +
        "Each call creates a separate note; it does not change an existing one.",
      inputSchema: CreateNoteInput,
      outputSchema: Note,
      // Not idempotent: calling it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, category, customer }, ctx) =>
      // create_note isn't idempotent: a write can fail after KV has stored it,
      // and a blind retry would save the note twice. So the advice is to check first.
      withStorageErrors(
        "create_note",
        "It may or may not have been saved: call list_notes to check before trying again, so the note isn't saved twice.",
        async () => {
          const now = new Date();
          const note: Note = {
            id: newNoteId(now),
            title,
            body,
            category,
            ...(customer ? { customer } : {}),
            createdAt: now.toISOString(),
          };
          // Saved under the caller's own company and user prefix.
          await putNote(kv, getCaller(ctx), note);
          // A new note is a new note:// resource, so the resource list changed.
          changes.listChanged();
          return {
            content: [{ type: "text", text: `Saved note "${note.title}" with ID ${note.id}.` }],
            structuredContent: note,
          };
        },
      ),
  );
}
