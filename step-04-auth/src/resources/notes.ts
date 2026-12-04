import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { getCaller } from "../auth/caller";
import { formatNoteText, getNote, listNotes, NoteId, noteUri } from "../notes/store";

// Tools are chosen by the model. Resources are chosen by the app or the user:
// the host lists them (often in a picker) and attaches the ones the user picks
// to the conversation. So each note is published here as read-only data at
// note://{id}, next to the tools that change notes.

// The picker shows the newest notes only. One KV list call returns up to 1,000
// keys, but a picker with hundreds of entries is hard to use, and the
// list_notes tool can page through every note when the model needs them.
const RESOURCE_LIST_LIMIT = 100;

const MIME_TYPE = "text/markdown";

export function registerNoteResources(server: McpServer, kv: KVNamespace): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: one entry per note, built from KV metadata only, so
      // listing needs one KV call, not one per note.
      // Only the caller's own notes, like list_notes. The list differs per user,
      // so it must never be cached for others: createServer marks resources/list
      // as private.
      list: async (ctx) => {
        const { notes } = await listNotes(kv, getCaller(ctx), { limit: RESOURCE_LIST_LIMIT });
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.id,
            title: note.title,
            description: [note.category, note.customer, note.createdAt.slice(0, 10)].filter(Boolean).join(" · "),
            mimeType: MIME_TYPE,
            annotations: { lastModified: note.createdAt },
          })),
        };
      },
    }),
    {
      title: "Sales note",
      description:
        "One saved sales note (title, category, customer, date and full text) as Markdown. " +
        "Attach a note to the chat to give the assistant its full text.",
      mimeType: MIME_TYPE,
      // Notes change often, and from step 4 each user sees only their own, so
      // only the requesting client may cache a note, and only briefly.
      cacheHint: { cacheScope: "private", ttlMs: 30_000 },
    },
    // resources/read: the note's text, or a spec-compliant error.
    async (uri, { id }, ctx) => {
      // Never trust the URI: check it is a real note ID before using it as a KV key.
      const parsedId = NoteId.safeParse(id);
      if (!parsedId.success) throw new ResourceNotFoundError(uri.href);

      let lookup: Awaited<ReturnType<typeof getNote>>;
      try {
        // Someone else's note:// URI reads as "not found", the same as a deleted one.
        lookup = await getNote(kv, getCaller(ctx), parsedId.data);
      } catch (error) {
        // The real error goes to Workers Logs, never to the client.
        console.error("resources/read failed", error);
        throw new ProtocolError(ProtocolErrorCode.InternalError, "The notes store didn't respond. Try again in a moment.");
      }

      // A missing note is -32602 (the spec forbids an empty contents array).
      if (lookup.status === "missing") throw new ResourceNotFoundError(uri.href);
      if (lookup.status === "unreadable") {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "This note's saved data is damaged and can't be shown. It can still be deleted with delete_note.",
        );
      }

      return {
        contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: formatNoteText(lookup.note) }],
      };
    },
  );
}
