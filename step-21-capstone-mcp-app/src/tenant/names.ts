import { z } from "zod";
import type { TenantContext } from "./context";

/**
 * Tenant-scoped names: every key, object name and background message starts
 * from the tenant context, never from tool input (TENANCY.md, sections 5.4 and
 * 5.8). Build them only with these helpers, so two companies can never share
 * an entry and no code has to remember the prefix.
 */

// A part is one segment between ":" separators. Letters, digits and a few
// safe symbols only: no ":" (a part with one could pose as a deeper key, like
// "settings:user:<someone>"), no spaces, nothing empty.
const Part = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, 'Key parts may use only letters, digits, ".", "_" and "-".');

// Workers KV refuses keys longer than 512 bytes.
const KV_KEY_MAX_BYTES = 512;

/**
 * A Workers KV key for the tenant's company: org:<orgId>:<part>:<part>...
 *
 *   tenantKey(tenant, "settings")              -> "org:abc:settings"
 *   tenantKey(tenant, "cache", "top_products") -> "org:abc:cache:top_products"
 *
 * Keys are per company. For per-user data inside the company, pass "user" and
 * tenant.userId as parts yourself, so the choice is visible where it's made.
 */
export function tenantKey(tenant: TenantContext, ...parts: [string, ...string[]]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  for (const part of parts) Part.parse(part);
  const key = ["org", tenant.orgId, ...parts].join(":");
  if (new TextEncoder().encode(key).length > KV_KEY_MAX_BYTES) {
    throw new Error(`KV key is longer than ${KV_KEY_MAX_BYTES} bytes.`);
  }
  return key;
}

/**
 * A Durable Object name (for idFromName) built from the verified company and
 * user, never from tool input:
 *
 *   tenantObjectName(tenant)            -> "org:<orgId>:user:<userId>"  per-user state (drafts, rate limits)
 *   tenantObjectName(tenant, "company") -> "org:<orgId>"                company-wide state (quotas)
 */
export function tenantObjectName(tenant: Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "userId">>, scope: "user" | "company" = "user"): string {
  if (scope === "company") return `org:${tenant.orgId}`;
  // A per-user name needs the user: never fall back to the company's object.
  if (!tenant.userId) throw new Error("A per-user object name needs the user ID.");
  return `org:${tenant.orgId}:user:${tenant.userId}`;
}

/**
 * What every queue message, Workflow run, task and event carries about who it
 * is for. Background work runs long after the request that started it, so its
 * handler parses the envelope with this schema, then re-checks the user's
 * CURRENT membership and role (resolveTenant) before touching data or doing
 * anything consequential. The envelope says who asked; it never proves they
 * still may.
 *
 * No role in it on purpose: a role captured when the work began may be out of
 * date by the time it runs.
 */
export const TenantEnvelope = z.object({
  orgId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  userId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  requestId: z.uuid(),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

/** The envelope for background work started by this request. */
export function tenantEnvelope(tenant: TenantContext): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}
