import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerImportStatus } from "./tools/import-status";
import { registerSalesReportTools } from "./tools/sales-report";
import { registerSalesReportTask } from "./tools/sales-report-task";
import { registerEventsExtension } from "./events/extension";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanyPlaybook } from "./tools/company-playbook";
import { registerCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerDraftOrderTools } from "./tools/draft-order";
import { registerFindProducts } from "./tools/find-products";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerSalesDashboard } from "./tools/sales-dashboard";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerCompanyMemberTools } from "./tools/members";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerWhoami } from "./tools/whoami";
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
 * - D1 (AUTH_DB) holds sign-in data: users, companies, memberships, tokens.
 * - Neon Postgres holds the business data: the sales tables. A shared-tier
 *   company's are in the shared database (HYPERDRIVE); an enterprise
 *   company's are in its own Neon database (its own TENANT_DB_* binding).
 *   The Worker connects through Hyperdrive as the connector role
 *   (stockroom_app), never as the owner, and every tool runs its queries
 *   inside forTenant (src/db/tenant.ts), one company per transaction.
 *
 * Every tool runs fixed SQL written in src/db/. Most only read; the ones that
 * write are create_order, submit_draft, bulk_import_orders (through the queue), the admin-only company tools and
 * add_policy_document.
 * None accepts SQL, a table name, a company ID or a user ID from the
 * model. Every request reaching this factory has already passed the token
 * check in src/auth/identity.ts, and each handler reads the tenant context
 * (company, user, current role, tier) with getTenant(ctx) from src/tenant/,
 * so every query is scoped to the caller's company.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-20",
    version: "0.15.0",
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
  // Step 16: results holding other people's text (orders, imports, events) say it is data, not instructions.
  markUntrustedResults(server);

  // The sales tools take no database: each calls forTenant (src/db/tenant.ts),
  // which asks the tenant router (src/tenant/router.ts) for this company's
  // database. No tool knows whether that is the shared tables or the
  // company's own Neon database.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  // Step 19: several views as one screen, for the broad questions (DASHBOARD.md).
  registerSalesDashboard(server);
  // Search by meaning (pgvector): the company's own sales policies, cited or
  // abstained, and its products by description. Both read only.
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  // Admins only: add or replace a policy document, embedded through the AI binding.
  registerAddPolicyDocument(server);
  // A new order, in one transaction.
  registerCreateOrder(server);
  // Read-only: shows the order form widget, which calls create_order itself.
  registerOpenOrderForm(server);
  // An order built over several messages: the draft lives in the user's own
  // UserState Durable Object (src/state/), and submit_draft saves it to Neon
  // through the same path as create_order.
  registerDraftOrderTools(server);
  // Admins only: many orders from a CSV, written in the background by this
  // Worker's queue consumer (src/import/consumer.ts); then its progress.
  registerBulkImportOrders(server);
  registerImportStatus(server);
  // Year-end sales reports, built by a Cloudflare Workflow (src/reports/workflow.ts):
  // any member starts and follows one; an admin approves it for publishing.
  registerSalesReportTools(server);
  // The same reports as MCP tasks (io.modelcontextprotocol/tasks): generate_sales_report
  // returns a task to clients that support the extension, and tasks/get follows it.
  registerSalesReportTask(server);
  // Events (io.modelcontextprotocol/events): order.created and
  // sales.threshold_reached, by events/poll or a signed webhook
  // (events/subscribe), delivered through the events queue.
  registerEventsExtension(server);
  // The same events as a plain tool, for clients without the extension (Claude, MCP Inspector).
  registerListRecentEvents(server);

  registerWhoami(server, env.AUTH_DB);
  // Step 20: the company's plan and this month's usage. Always free, so a
  // company that has used everything can still see why.
  registerGetMyPlan(server);
  registerChangePlan(server);
  // Admins only: the handler checks the caller's current role.
  registerListCompanyMembers(server, env.AUTH_DB);

  // The company itself: which companies the user is in (no tool switches the
  // connection's company), its settings (Neon, cached in KV), and its people
  // (Better Auth's organization plugin). Every write here is for admins only.
  registerCompanySettings(server);
  registerCompanyMemberTools(server);
  // Admins only: the company playbook, served back as the company-playbook skill.
  registerCompanyPlaybook(server);

  // MCP Apps widgets (ui:// resources): static React bundles from widgets/,
  // shown by the host next to the results of the tools that link to them.
  registerWidgetResources(server);

  // Skills over MCP: the shared monthly-sales-review playbook for everyone,
  // and each company's own company-playbook, served only to that company.
  registerSkills(server);

  return server;
}
