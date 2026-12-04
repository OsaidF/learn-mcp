// What the write tools tell the outside world after they change a note.
//
// The tools don't know about the MCP handler; they get this small interface,
// and src/index.ts connects it to the handler's notify controls. Tests or a
// later step can pass a different implementation.
export interface NoteChanges {
  /** The set of notes changed (one was created or deleted): clients should re-list resources. */
  listChanged(): void;
  /** One note changed or was removed: clients watching its note:// URI should re-read it. */
  noteChanged(id: string): void;
}
