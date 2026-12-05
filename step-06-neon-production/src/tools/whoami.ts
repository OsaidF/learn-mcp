import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Caller, getCaller } from "../auth/caller";
import { withStorageErrors } from "./errors";

const WhoamiOutput = Caller.extend({
  companyName: z.string().describe("The name of the company this connection is for."),
}).describe("The signed-in user, the company this connection is for, and their role in it.");

// Shows how every handler reads the caller: from the request context the SDK
// passes as the second argument, never from the tool's own arguments. That is
// why the input schema is empty: there is nothing a caller could pass to look
// like someone else.
export function registerWhoami(server: McpServer, db: D1Database): void {
  server.registerTool(
    "whoami",
    {
      title: "Who am I connected as?",
      description:
        "Show which account and company this connection uses, and the user's role there (admin or member). " +
        "Use this when the user asks who they are signed in as, which company they're connected to, or what they're allowed to do.",
      inputSchema: z.object({}),
      outputSchema: WhoamiOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) =>
      withStorageErrors("whoami", "Try again in a moment.", async () => {
        const caller = getCaller(ctx);
        const company = await db
          .prepare("select name from organization where id = ?")
          .bind(caller.orgId)
          .first<{ name: string }>();
        const output = { ...caller, companyName: company?.name ?? "(unnamed company)" };
        return {
          content: [
            {
              type: "text" as const,
              text: `Connected to ${output.companyName} as ${caller.role} (user ID ${caller.userId}).`,
            },
          ],
          structuredContent: output,
        };
      }),
  );
}
