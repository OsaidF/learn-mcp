import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerWhoami } from "./tools/whoami";

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so nothing here may
 * outlive the request: no shared server, counters or caches in module scope.
 *
 * Two databases, each for one job:
 * - D1 (AUTH_DB) holds sign-in data: users, companies, memberships, tokens.
 * - Neon Postgres (DATABASE_URL) holds the business data: the sales tables.
 *
 * Every tool here is read-only and runs fixed SQL written in src/db/. None
 * accepts SQL, a table name, a company ID or a user ID from the model. Every
 * request reaching this factory has already passed the token check in
 * src/auth/identity.ts, and each handler reads the verified caller with
 * getCaller(ctx), so every query is scoped to the caller's company.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.5.0",
  });

  // The factory isn't handed the Worker's env, so read the bindings from
  // cloudflare:workers and pass them in: the tools don't depend on where they
  // come from. DATABASE_URL is a secret (.dev.vars locally, `wrangler secret
  // put` when deployed); a tool reports a clear error if it is missing.
  const databaseUrl = env.DATABASE_URL;
  registerDescribeSchema(server, databaseUrl);
  registerAnswerBusinessQuestion(server, databaseUrl);
  registerCompareDesigns(server, databaseUrl);

  registerWhoami(server, env.AUTH_DB);
  // Admins only: the handler checks the caller's current role.
  registerListCompanyMembers(server, env.AUTH_DB);

  return server;
}
