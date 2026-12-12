import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerEventsExtension } from "./events/extension";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerCompanyPlaybook } from "./tools/company-playbook";
import { registerCompanySettings } from "./tools/company-settings";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerCompanyMemberTools } from "./tools/members";
import { registerWhoami } from "./tools/whoami";
import { registerStockTools } from "./tools/stock";
import { registerSupplierTools } from "./tools/suppliers";
import { registerPurchaseOrderTools } from "./tools/purchase-orders";
import { registerInventoryDashboard } from "./tools/dashboard";
import { registerImportTools } from "./tools/imports";
import { registerInventoryResources } from "./resources/inventory";
import { registerWeeklyStockCheck } from "./prompts/weekly-stock-check";
import { registerSkills } from "./skills/source";
import { registerWidgetResources } from "./widgets/resources";
import { guardToolScopes } from "./auth/tool-scope-guard";
import { markUntrustedResults } from "./tools/text";
import { auditToolCalls } from "./audit/audit";
import { limitReadTools } from "./tools/rate-limit";
import { enforcePlan } from "./billing/enforce";
import { registerChangePlan } from "./tools/change-plan";
import { registerGetMyPlan } from "./tools/get-my-plan";

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so nothing here may
 * outlive the request: no shared server, counters or caches in module scope.
 *
 * Two databases, each for one job:
 * - D1 (AUTH_DB) holds sign-in data: users, companies, memberships and roles
 *   (owner, manager, staff), tokens, and the tenants catalog.
 * - Neon Postgres holds the business data. A shared-tier company's rows are
 *   in the shared database (HYPERDRIVE); an enterprise company's are in its
 *   own Neon database (its own TENANT_DB_* binding, through the tenant
 *   router). The Worker connects through Hyperdrive as the connector role
 *   (stockroom_app), never as the owner, and every tool runs its queries
 *   inside forTenant (src/db/tenant.ts), one company per transaction, with
 *   row-level security on every table.
 *
 * This is Stockroom Inventory's clean base (step 21): the company, its
 * people, settings, playbook, plan and events. The inventory tools (products,
 * stock, suppliers, purchase orders) and their widgets are added on top.
 *
 * No tool accepts SQL, a table name, a company ID or a user ID from the
 * model. Every request reaching this factory has already passed the token
 * check in src/auth/identity.ts, and each handler reads the tenant context
 * (company, user, current role, tier) with getTenant(ctx) from src/tenant/,
 * so every query is scoped to the caller's company.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-inventory",
    version: "0.1.0",
  });

  // Every tool registered below first checks the connection has the scope it
  // needs (src/auth/scopes.ts). Must come before the first registerTool.
  // Step 16: every tool call is audited (src/audit/audit.ts). Installed first,
  // so it runs outermost and also records calls the guards below refuse.
  auditToolCalls(server);
  guardToolScopes(server);
  // Step 16: read-only tools count against the user's read (and search) limits.
  limitReadTools(server);
  // Step 20: every tool call is checked against the company's plan and counted
  // in its CompanyUsage Durable Object (src/billing/enforce.ts). After the rate
  // limits, so a refused burst never uses up the monthly allowance.
  enforcePlan(server);
  // Step 16: results holding other people's text (records, imports, events) say it is data, not instructions.
  markUntrustedResults(server);

  // Events (io.modelcontextprotocol/events): stock.low, po.approved and
  // delivery.received, by events/poll or a signed webhook (events/subscribe),
  // delivered through the events queue.
  registerEventsExtension(server);
  // The same events as a plain tool, for clients without the extension (Claude, MCP Inspector).
  registerListRecentEvents(server);

  registerWhoami(server, env.AUTH_DB);
  // Step 20: the company's plan and this month's usage. Always free, so a
  // company that has used everything can still see why.
  registerGetMyPlan(server);
  registerChangePlan(server);
  // The owner only: the handler checks the caller's current role.
  registerListCompanyMembers(server, env.AUTH_DB);

  // The company itself: which companies the user is in (no tool switches the
  // connection's company), its settings (Neon, cached in KV), and its people
  // (Better Auth's organization plugin). Every write here is for the owner only.
  registerCompanySettings(server);
  registerCompanyMemberTools(server);
  // Managers and the owner: the company playbook, served back as the company-playbook skill.
  registerCompanyPlaybook(server);

  // The inventory core: products and stock, suppliers, purchase orders.
  registerStockTools(server);
  registerSupplierTools(server);
  registerPurchaseOrderTools(server);
  registerInventoryDashboard(server);
  // The Queues extra: CSV price lists and stock counts, written in the background.
  registerImportTools(server);

  // MCP Apps widgets (ui:// resources): static React bundles from widgets/,
  // shown by the host next to the results of the tools that link to them.
  registerWidgetResources(server);

  // Reference data the user attaches (supplier terms, the catalog) and the
  // one prompt, "weekly stock check" (the resources extra).
  registerInventoryResources(server);
  registerWeeklyStockCheck(server);

  // Skills over MCP: the shared weekly-reorder-review skill, and each
  // company's own company-playbook, served only to that company.
  registerSkills(server);

  return server;
}
