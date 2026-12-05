import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerWhoami } from "./tools/whoami";

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so nothing here may
 * outlive the request: no shared server, counters or caches in module scope.
 *
 * Two databases, each for one job:
 * - D1 (AUTH_DB) holds sign-in data: users, companies, memberships, tokens.
 * - Neon Postgres (the HYPERDRIVE binding) holds the business data: the sales
 *   tables. The Worker connects through Hyperdrive as the connector role
 *   (stockroom_app), never as the owner, and every tool runs its queries
 *   inside forTenant (src/db/tenant.ts), one company per transaction.
 *
 * Every tool runs fixed SQL written in src/db/, and all but create_order only
 * read. None accepts SQL, a table name, a company ID or a user ID from the
 * model. Every request reaching this factory has already passed the token
 * check in src/auth/identity.ts, and each handler reads the verified caller
 * with getCaller(ctx), so every query is scoped to the caller's company.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.6.0",
  });

  // The factory isn't handed the Worker's env, so read the bindings from
  // cloudflare:workers and pass them in: the tools don't depend on where they
  // come from. HYPERDRIVE is bound in wrangler.jsonc; locally it points at the
  // dev branch (.env). A tool reports a clear error if it is missing.
  const db = env.HYPERDRIVE;
  registerDescribeSchema(server, db);
  registerAnswerBusinessQuestion(server, db);
  registerCompareDesigns(server, db);
  registerListOrders(server, db);
  registerGetSalesSummary(server, db);
  // The one tool that writes: a new order, in one transaction.
  registerCreateOrder(server, db);

  registerWhoami(server, env.AUTH_DB);
  // Admins only: the handler checks the caller's current role.
  registerListCompanyMembers(server, env.AUTH_DB);

  return server;
}
