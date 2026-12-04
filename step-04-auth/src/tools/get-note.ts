import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNote, Note, NoteId } from "../notes/store";
import { getCaller } from "../auth/caller";
import { toolError, withStorageErrors } from "./errors";

const GetNoteInput = z.object({ id: NoteId });

export function registerGetNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Return one saved sales note in full, including its text, by its ID. " +
        "Use this when the user asks what a specific note says. " +
        "If you don't have the note's ID, call list_notes first to find it.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) =>
      withStorageErrors("get_note", "Try again in a moment.", async () => {
        // The owner comes from the verified token, never from the arguments.
        const lookup = await getNote(kv, getCaller(ctx), id);
        if (lookup.status === "missing") {
          return toolError(
            `No note has the ID ${id}. It may have been deleted, or the ID was mistyped. ` +
              "Call list_notes to see the notes that exist and their IDs.",
          );
        }
        if (lookup.status === "unreadable") {
          return toolError(
            `The note with ID ${id} exists but its stored data is damaged, so it can't be shown. ` +
              "Tell the user. They can delete it with delete_note and save it again with create_note.",
          );
        }
        const note = lookup.note;
        return {
          // Include the body: a host that only reads the text must still see what
          // the note says, since that is the whole point of get_note.
          content: [
            {
              type: "text",
              text:
                `Note "${note.title}" (${note.category}${note.customer ? `, ${note.customer}` : ""}), ` +
                `created ${note.createdAt}:\n${note.body}`,
            },
          ],
          structuredContent: note,
        };
      }),
  );
}
