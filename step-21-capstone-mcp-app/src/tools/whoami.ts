import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant, TenantContext } from "../tenant/context";
import { withStorageErrors } from "./errors";

// The request ID is left out: it identifies one call in the logs, not the user.
const WhoamiOutput = TenantContext.pick({ userId: true, orgId: true, role: true, tier: true }).extend({
  companyName: z.string().describe("The name of the company this connection is for."),
}).describe("The signed-in user, the company this connection is for, and their role in it.");

// Shows how every handler reads the tenant context: from the request context the SDK
// passes as the second argument, never from the tool's own arguments. That is
// why the input schema is empty: there is nothing a caller could pass to look
// like someone else.
export function registerWhoami(server: McpServer, db: D1Database): void {
  server.registerTool(
    "whoami",
    {
      title: "Who am I connected as?",
      description:
        "Show which account and company this connection uses, the user's role there (owner, manager or staff), and the company's data tier. " +
        "Use this when the user asks who they are signed in as, which company they're connected to, or what they're allowed to do.",
      inputSchema: z.object({}),
      outputSchema: WhoamiOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) =>
      withStorageErrors("whoami", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const company = await db
          .prepare("select name from organization where id = ?")
          .bind(tenant.orgId)
          .first<{ name: string }>();
        const { userId, orgId, role, tier } = tenant;
        const output = { userId, orgId, role, tier, companyName: company?.name ?? "(unnamed company)" };
        return {
          content: [
            {
              type: "text" as const,
              text: `Connected to ${output.companyName} as ${role} (user ID ${userId}).`,
            },
          ],
          structuredContent: output,
        };
      }),
  );
}
