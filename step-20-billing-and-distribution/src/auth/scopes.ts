import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// Scopes per tool (book lesson 18.7; MCP security best practices, "Scope
// minimization").
//
// A scope is what the user let THIS CLIENT do when they connected (it is in
// the access token). A role is what the USER may do in the company (read
// from D1 on every request). A call needs both: the scope, checked here, and
// the role, checked inside the tool. They are two independent guards, so a
// token stolen from a client that was only given sales:read can't change
// anything, even if its user is an admin.
//
// Three scopes, from least to most power. They don't include each other: a
// token has exactly the ones it lists.
//   sales:read     look things up: every read-only tool, widgets, skills,
//                  task status and events. Every /mcp request needs it.
//   sales:write    change sales data as a member: orders, drafts, reports.
//   company:admin  run the company: members, settings, playbook, policies,
//                  imports and report approval. The tool still checks that
//                  the user's current role is admin.

export const Scope = z.enum(["sales:read", "sales:write", "company:admin"]);
export type Scope = z.infer<typeof Scope>;

/** Every scope this server's /mcp understands, in the order a client should ask for them. */
export const MCP_SCOPES: readonly Scope[] = Scope.options;

/** The scope every /mcp request needs, whatever it is. */
export const BASE_SCOPE: Scope = "sales:read";

/**
 * The scope each tool needs. EVERY tool must be listed: a tool missing here
 * is refused (fail closed), and a test checks that the list matches the tools
 * the server registers.
 */
export const TOOL_SCOPES = {
  // Read-only: sales:read.
  whoami: "sales:read",
  list_my_companies: "sales:read",
  get_company_settings: "sales:read",
  describe_schema: "sales:read",
  compare_designs: "sales:read",
  answer_business_question: "sales:read",
  get_sales_summary: "sales:read",
  show_sales_dashboard: "sales:read",
  list_orders: "sales:read",
  search_sales_policy: "sales:read",
  find_products: "sales:read",
  list_recent_events: "sales:read",
  get_import_status: "sales:read",
  get_report_status: "sales:read",
  view_draft: "sales:read",
  open_order_form: "sales:read",
  // Step 20: the company's plan and this month's usage. Any member may look.
  get_my_plan: "sales:read",

  // A member's changes to sales data: sales:write.
  create_order: "sales:write",
  add_to_draft: "sales:write",
  clear_draft: "sales:write",
  submit_draft: "sales:write",
  start_sales_report: "sales:write",
  generate_sales_report: "sales:write",

  // Admin tools: company:admin (and the admin role, checked in each tool).
  // list_company_members only reads, but it shows every member's email, so
  // it is an admin's tool, not a lookup any connected app should have.
  list_company_members: "company:admin",
  invite_member: "company:admin",
  remove_member: "company:admin",
  update_company_settings: "company:admin",
  update_company_playbook: "company:admin",
  add_policy_document: "company:admin",
  bulk_import_orders: "company:admin",
  approve_report: "company:admin",
  // Step 20: start a paid plan or change it, on Stripe's page. Admins only (re-checked in the handler).
  change_plan: "company:admin",
} as const satisfies Record<string, Scope>;

export type ToolName = keyof typeof TOOL_SCOPES;

/**
 * The scope each JSON-RPC method needs, apart from tools/call (which depends
 * on the tool). A method not listed here needs only BASE_SCOPE: listing
 * tools, reading resources (widgets, skills) and the protocol's own methods
 * change nothing.
 */
const METHOD_SCOPES: Record<string, Scope> = {
  // Answering the size question or cancelling a report changes it.
  "tasks/update": "sales:write",
  "tasks/cancel": "sales:write",
};

/** The scope a tool needs, or null if this server doesn't know the tool. */
export function scopeForTool(name: string): Scope | null {
  return Object.hasOwn(TOOL_SCOPES, name) ? TOOL_SCOPES[name as ToolName] : null;
}

/**
 * The scope one JSON-RPC message needs. An unknown tool needs company:admin,
 * the most a token can hold, so a name this table forgot never slips through
 * with less; the tool itself then answers that it doesn't exist.
 */
export function scopeForMessage(message: unknown): Scope {
  const parsed = z.object({ method: z.string(), params: z.object({ name: z.unknown() }).partial().optional() }).safeParse(message);
  if (!parsed.success) return BASE_SCOPE;
  const { method, params } = parsed.data;
  if (method === "tools/call") {
    return typeof params?.name === "string" ? (scopeForTool(params.name) ?? "company:admin") : BASE_SCOPE;
  }
  return METHOD_SCOPES[method] ?? BASE_SCOPE;
}

/** Does this token's scope list include `needed`? */
export function hasScope(scopes: readonly string[] | undefined, needed: Scope): boolean {
  return (scopes ?? []).includes(needed);
}

/** The scopes of the token behind this request, from the SDK's per-request context. */
export function scopesOf(ctx: { http?: { authInfo?: AuthInfo } }): readonly string[] {
  return ctx.http?.authInfo?.scopes ?? [];
}

/** The message a missing scope gets, the same at the HTTP layer and inside a tool. */
export function missingScopeMessage(needed: Scope, what: string): string {
  return (
    `Forbidden (403): ${what} needs the ${needed} permission, and this connection wasn't given it. ` +
    `Reconnect the app and allow ${needed} to use it. Nothing was done.`
  );
}
