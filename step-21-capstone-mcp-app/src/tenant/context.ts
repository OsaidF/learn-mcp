import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The tenant context: who is calling, for which company, with what rights.
 * Resolved ONCE per request, in /mcp's token check (src/auth/identity.ts), and
 * handed to every tool, resource and prompt handler. See TENANCY.md section 5.1.
 *
 * - orgId: the company, from the verified token's org_id claim. The user picked
 *   it when they connected, and a token speaks for that one company for its
 *   whole life. Never from a tool argument, a header or anything the model writes.
 * - userId: the token's subject, checked by its signature.
 * - role: the user's role in that company RIGHT NOW, read from D1's member
 *   table on this request, not from the token. Removing or demoting someone
 *   takes effect on their next call.
 * - tier: which isolation model holds the company's data (TENANCY.md, section 3),
 *   from the tenants catalog in D1, read in the same query as the membership.
 * - dbBinding: for an enterprise company, the Hyperdrive binding of its own
 *   database; null on the shared tier. Only the tenant router reads it.
 * - requestId: a fresh ID for this request, so its log lines (and later its
 *   queue messages, runs, tasks and events) can be joined up.
 *
 * Membership decides WHICH company's data a call may touch (no membership, no
 * context, no call). The role decides WHAT the call may do there (requireRole).
 */
// Stockroom Inventory's three roles, from least to most power (NOTES.md):
//   staff    look things up, record receipts and counts, draft purchase orders
//   manager  also approve or cancel POs, edit products, suppliers and the playbook
//   owner    also members, company settings and the plan
export const Role = z.enum(["staff", "manager", "owner"]);
export type Role = z.infer<typeof Role>;

/** Each role's rank: a higher role can do everything a lower one can. */
const RANK: Record<Role, number> = { staff: 1, manager: 2, owner: 3 };

export const Tier = z.enum(["shared", "enterprise"]);
export type Tier = z.infer<typeof Tier>;

// Better Auth IDs are 32 letters and digits. Accepting only that shape keeps
// every name built from an ID (tenantKey, tenantObjectName) unambiguous: an ID
// can never contain the ":" separator.
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const TenantContext = z.object({
  orgId: Id,
  userId: Id,
  role: Role,
  tier: Tier,
  dbBinding: z.string().regex(/^TENANT_DB_[A-Z0-9_]+$/).nullable(),
  requestId: z.uuid(),
});
export type TenantContext = z.infer<typeof TenantContext>;

/** Why there is no tenant context for a request: each becomes a 403 with its own message. */
export type Refusal = "no_company_in_token" | "not_a_member" | "unknown_role" | "company_not_set_up";

/**
 * Builds the tenant context from a token's verified claims and the auth
 * database, or says why this request may not touch any company's data.
 */
export async function resolveTenant(
  authDb: D1Database,
  claims: { userId: string | undefined; orgId: string | undefined },
): Promise<{ ok: true; tenant: TenantContext } | { ok: false; refusal: Refusal }> {
  const { userId, orgId } = claims;
  if (!userId || !orgId || !Id.safeParse(userId).success || !Id.safeParse(orgId).success) {
    return { ok: false, refusal: "no_company_in_token" };
  }

  // One query: is this user STILL in the company the token was issued for,
  // with what role, and where does that company's data live? The left join
  // keeps "not a member" and "company not set up" apart.
  const row = await authDb
    .prepare(
      `select m.role, t.tier, t.db_binding as dbBinding
         from member m left join tenants t on t.org_id = m.organizationId
        where m.userId = ? and m.organizationId = ?`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; dbBinding: string | null }>();
  if (!row) return { ok: false, refusal: "not_a_member" };

  // Role: only the three this server knows. Anything else (say, a role added
  // later in the database) gets no access until the code knows what it may do.
  const role = Role.safeParse(row.role);
  if (!role.success) return { ok: false, refusal: "unknown_role" };

  // No catalog row (or one this code can't read): refuse. Never assume the
  // shared tier, or an enterprise company whose row went missing would have
  // its data read from, and written to, the shared database.
  const route = z.object({ tier: Tier, dbBinding: TenantContext.shape.dbBinding }).safeParse(row);
  if (!route.success) return { ok: false, refusal: "company_not_set_up" };

  return {
    ok: true,
    tenant: { orgId, userId, role: role.data, ...route.data, requestId: crypto.randomUUID() },
  };
}

/** Can this tenant's role do something that needs `needed`? Owners can do everything managers can, and managers everything staff can. */
export function hasRole(tenant: Pick<TenantContext, "role">, needed: Role): boolean {
  return RANK[tenant.role] >= RANK[needed];
}

/** Where /mcp puts the tenant context inside the SDK's AuthInfo. */
const TENANT_KEY = "tenant";

/**
 * Stands in for the token in AuthInfo, which the SDK's type requires. The real
 * token never reaches a handler: nothing past /mcp's guard needs it, and code
 * that can't read it can't pass it on to another service (token passthrough).
 */
export const TOKEN_WITHHELD = "[withheld: verified at /mcp, never passed on]";

export function toAuthInfo(tenant: TenantContext, details: Omit<AuthInfo, "token" | "extra">): AuthInfo {
  return { ...details, token: TOKEN_WITHHELD, extra: { [TENANT_KEY]: tenant } };
}

/**
 * The tenant context for this request, from the context the SDK hands every
 * tool, resource and prompt handler (its second argument). Throws if it is
 * missing: /mcp only runs handlers after resolving a tenant, so a missing one
 * is a bug, never a normal case, and no handler may carry on without it.
 */
export function getTenant(ctx: { http?: { authInfo?: AuthInfo } }): TenantContext {
  return TenantContext.parse(ctx.http?.authInfo?.extra?.[TENANT_KEY]);
}
