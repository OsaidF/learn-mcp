import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// Scopes per tool (book lesson 18.7; MCP security best practices, "Scope
// minimization").
//
// A scope is what the user let THIS CLIENT do when they connected (it is in
// the access token). A role is what the USER may do in the company (read
// from D1 on every request). A call needs both: the scope, checked here, and
// the role, checked inside the tool. They are two independent guards, so a
// token stolen from a client that was only given inventory:read can't change
// anything, even if its user is the owner.
//
// Three scopes, from least to most power. They don't include each other: a
// token has exactly the ones it lists.
//   inventory:read   look things up: every read-only tool, widgets, skills and
//                    events. Every /mcp request needs it.
//   inventory:write  change inventory data: stock movements, purchase orders,
//                    products and suppliers (the tool still checks the role,
//                    for example manager to approve a purchase order).
//   company:admin    run the company: members, settings, playbook and plan.
//                    The tool still checks the user's current role.

export const Scope = z.enum(["inventory:read", "inventory:write", "company:admin"]);
export type Scope = z.infer<typeof Scope>;

/** Every scope this server's /mcp understands, in the order a client should ask for them. */
export const MCP_SCOPES: readonly Scope[] = Scope.options;

/** The scope every /mcp request needs, whatever it is. */
export const BASE_SCOPE: Scope = "inventory:read";

/**
 * The scope each tool needs. EVERY tool must be listed: a tool missing here
 * is refused (fail closed), and a test checks that the list matches the tools
 * the server registers.
 */
export const TOOL_SCOPES = {
  // Read-only: inventory:read.
  whoami: "inventory:read",
  list_my_companies: "inventory:read",
  get_company_settings: "inventory:read",
  list_recent_events: "inventory:read",
  // The company's plan and this month's usage. Any member may look.
  get_my_plan: "inventory:read",

  list_stock: "inventory:read",
  get_product: "inventory:read",
  list_suppliers: "inventory:read",
  get_supplier: "inventory:read",
  list_purchase_orders: "inventory:read",
  get_purchase_order: "inventory:read",
  suggest_reorders: "inventory:read",
  get_inventory_dashboard: "inventory:read",
  get_import_status: "inventory:read",
  get_reorder_playbook: "inventory:read",

  // Inventory changes: inventory:write (each tool still checks the role:
  // approving, cancelling and catalog changes need a manager).
  record_stock_movement: "inventory:write",
  create_purchase_order: "inventory:write",
  submit_purchase_order: "inventory:write",
  approve_purchase_order: "inventory:write",
  cancel_purchase_order: "inventory:write",
  receive_purchase_order: "inventory:write",
  upsert_product: "inventory:write",
  upsert_supplier: "inventory:write",
  archive_product: "inventory:write",
  start_import: "inventory:write",

  // Company administration: company:admin (and the role, checked in each tool).
  // list_company_members only reads, but it shows every member's email, so
  // it is an owner's tool, not a lookup any connected app should have.
  list_company_members: "company:admin",
  invite_member: "company:admin",
  remove_member: "company:admin",
  update_company_settings: "company:admin",
  update_company_playbook: "company:admin",
  change_plan: "company:admin",
} as const satisfies Record<string, Scope>;

export type ToolName = keyof typeof TOOL_SCOPES;

/**
 * The scope each JSON-RPC method needs, apart from tools/call (which depends
 * on the tool). A method not listed here needs only BASE_SCOPE: listing
 * tools, reading resources (widgets, skills) and the protocol's own methods
 * change nothing.
 */
const METHOD_SCOPES: Record<string, Scope> = {};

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
