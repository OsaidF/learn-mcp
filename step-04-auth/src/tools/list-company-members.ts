import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { toolError, withStorageErrors } from "./errors";

// A company can have many members; a page of 100 is plenty for this step and
// keeps the result small enough for the model's context.
const MAX_MEMBERS = 100;

const Member = z.object({
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("What they may do in the company: admin or member."),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 timestamp."),
});

const ListCompanyMembersOutput = z.object({
  members: z.array(Member).describe(`The company's members, oldest first, at most ${MAX_MEMBERS}.`),
  truncated: z.boolean().describe(`True when the company has more than ${MAX_MEMBERS} members and only the first ${MAX_MEMBERS} are shown.`),
});

export function registerListCompanyMembers(server: McpServer, db: D1Database): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "List the people in the user's company with their email addresses and roles. " +
        "Only company admins may use this; for anyone else it returns a permission error. " +
        "Use it when an admin asks who is in their company or who has which role.",
      // No company ID argument: the company is always the one this connection
      // is for, from the verified token.
      inputSchema: z.object({}),
      outputSchema: ListCompanyMembersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getCaller(ctx);
      // The role is the one /mcp looked up in D1 for this request, so a user
      // demoted a moment ago is already refused here.
      if (caller.role !== "admin") {
        return toolError(
          "Forbidden (403): only company admins can list members, and your role in this company is member. " +
            "Tell the user to ask one of their company's admins.",
        );
      }

      return withStorageErrors("list_company_members", "Try again in a moment.", async () => {
        const { results } = await db
          .prepare(
            `select u.name, u.email, m.role, m.createdAt as joinedAt
               from member m join user u on u.id = m.userId
              where m.organizationId = ?
              order by m.createdAt
              limit ?`,
          )
          .bind(caller.orgId, MAX_MEMBERS + 1)
          .all<{ name: string; email: string; role: string; joinedAt: string | number }>();

        const members = results.slice(0, MAX_MEMBERS).map((row) => ({
          name: row.name,
          email: row.email,
          // Only the roles this server knows; anything else is shown as member.
          role: row.role === "admin" ? ("admin" as const) : ("member" as const),
          joinedAt: new Date(row.joinedAt).toISOString(),
        }));
        const output = { members, truncated: results.length > MAX_MEMBERS };
        const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `${members.length} member(s):\n${lines.join("\n")}` +
                (output.truncated ? `\nOnly the first ${MAX_MEMBERS} are shown.` : ""),
            },
          ],
          structuredContent: output,
        };
      });
    },
  );
}
