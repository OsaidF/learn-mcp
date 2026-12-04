// ⚠️ A DELIBERATELY BAD TOOL, kept only for comparison with
// src/tools/create-note.ts. See tool-design-comparison.md.
//
// It is never registered: server.ts doesn't import this file, so it isn't in
// the deployed Worker and no client ever sees it. Don't copy anything from it.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Problem: a loose schema. Every field is an unconstrained string, nothing
// says what goes where, and "meta" accepts anything at all.
const SaveInput = z.object({
  text: z.string(),
  type: z.string().optional(),
  who: z.string().optional(),
  meta: z.unknown().optional(),
});

export function registerSave(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // Problem: a vague name. Save what? A note, a file, a setting, a draft?
    "save",
    {
      // Problem: no title, no description, no outputSchema and no annotations.
      inputSchema: SaveInput,
    },
    async ({ text, type, who, meta }) => {
      // Problem: the key is just a timestamp, so two saves in the same
      // millisecond overwrite each other, and the ID is never returned.
      const key = String(Date.now());
      // Problem: no limits, so a 5 MB "text" is stored and later read back
      // into the model's context. Problem: errors are thrown, not returned.
      await kv.put(key, JSON.stringify({ text, type, who, meta }));
      // Problem: the result says "ok", with no ID and no structured content,
      // so the model can't read, update or delete what it just saved.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
