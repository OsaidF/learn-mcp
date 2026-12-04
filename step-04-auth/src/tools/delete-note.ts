import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote, getNote, NoteId } from "../notes/store";
import type { NoteChanges } from "../notes/changes";
import { getCaller } from "../auth/caller";
import { toolError, withStorageErrors } from "./errors";

const DeleteNoteInput = z.object({ id: NoteId });

const DeleteNoteOutput = z.object({
  deletedId: NoteId.describe("The ID of the note that was deleted."),
  title: z.string().describe("The title the deleted note had, or \"(unreadable note)\" if its data was damaged."),
});

export function registerDeleteNote(server: McpServer, kv: KVNamespace, changes: NoteChanges): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one saved sales note by its ID. This cannot be undone. " +
        "Use this only when the user clearly asks to delete or remove a specific note. " +
        "If you don't have the note's ID, call list_notes first to find it.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      // Destructive: the host can ask the user before it runs. Idempotent:
      // deleting the same note twice leaves the same result (it is gone).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }, ctx) =>
      // Retrying is safe here: deleting a note twice leaves it just as gone.
      withStorageErrors("delete_note", "Try again in a moment.", async () => {
        // Look it up first, so a wrong ID gets a clear error instead of a
        // silent success (KV's delete does nothing when the key doesn't exist).
        // The owner comes from the verified token, never from the arguments.
        const lookup = await getNote(kv, getCaller(ctx), id);
        if (lookup.status === "missing") {
          return toolError(
            `No note has the ID ${id}, so nothing was deleted. It may already be gone, or the ID was mistyped. ` +
              "Call list_notes to see the notes that exist.",
          );
        }
        // A damaged note can still be deleted: that is how the user cleans it up.
        const title = lookup.status === "found" ? lookup.note.title : "(unreadable note)";
        await deleteNote(kv, getCaller(ctx), id);
        // The note:// resource is gone: tell list watchers and anyone watching this note.
        changes.listChanged();
        changes.noteChanged(id);
        const output = { deletedId: id, title };
        return {
          content: [{ type: "text", text: `Deleted note "${title}" (ID ${id}).` }],
          structuredContent: output,
        };
      }),
  );
}
