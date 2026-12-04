import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listNotes, NoteSummary } from "../notes/store";
import { getCaller } from "../auth/caller";
import { toolError } from "./errors";

const ListNotesInput = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("How many notes to return, newest first. Defaults to 20, at most 50."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("Leave this out for the first page. To get the next page, pass the nextCursor from the previous list_notes result."),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("The notes on this page, newest first, without their full text."),
  nextCursor: z
    .string()
    .optional()
    .describe("Present only when there are more notes. Pass it as cursor to get the next page."),
});

export function registerListNotes(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the user's own saved sales notes, newest first, with each note's ID, title, category, customer and date, but not its full text. " +
        "Use this when the user wants to see, browse or count their notes, or when you need a note's ID. " +
        "To read one note in full, use get_note with an ID from this list.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }, ctx) => {
      let page: Awaited<ReturnType<typeof listNotes>>;
      try {
        // Only the caller's own notes: the prefix comes from the verified token.
        page = await listNotes(kv, getCaller(ctx), { limit, cursor });
      } catch (error) {
        // With a cursor, the likely cause is a cursor KV didn't issue (made up,
        // or cut short). Starting over always works, so say that.
        if (cursor) {
          return toolError(
            "That cursor isn't valid. Pass nextCursor exactly as list_notes returned it, " +
              "or call list_notes without a cursor to start again from the newest note.",
          );
        }
        console.error("list_notes failed", error);
        return toolError("The notes store didn't respond, so list_notes could not finish. Try again in a moment.");
      }

      const output = { notes: page.notes, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      // The text is the fallback for hosts that don't read structuredContent,
      // so it carries the IDs the model needs for get_note and delete_note.
      const lines = page.notes.map(
        (note) => `- ${note.title} (${note.category}${note.customer ? `, ${note.customer}` : ""}), ID ${note.id}`,
      );
      // An empty page means different things with and without a cursor. Local
      // KV also returns an empty page for a made-up cursor instead of failing,
      // so don't let "no notes" be the answer to a bad cursor.
      const summary =
        page.notes.length > 0
          ? `Found ${page.notes.length} note(s), newest first:\n${lines.join("\n")}` +
            (page.nextCursor ? "\nThere are more notes: pass nextCursor to see the next page." : "")
          : cursor
            ? "No more notes after this point. If you expected more, call list_notes without a cursor to start again from the newest note."
            : "There are no notes yet. Use create_note to save one.";
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: output,
      };
    },
  );
}
