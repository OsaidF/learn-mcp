import { z } from "zod";
import { type TenantContext, Tier } from "./context";
import type { TenantEnvelope } from "./names";

/**
 * A tenant context for BACKGROUND work itself (the import queue consumer, the
 * sales-report Workflow), built from the tenants catalog in D1, so the router
 * still sends an enterprise company to its own database.
 *
 * It is not the user's identity: it carries the LEAST role (member) and is
 * used only to read the company's sales and update the job's own records. It
 * proves nothing about whether the user may still act: before anything
 * consequential, the caller re-checks the user with resolveTenant.
 *
 * Returns null when the company isn't in the catalog: there is nowhere to
 * write, and no tier may be assumed.
 */
export async function serviceIdentity(authDb: D1Database, envelope: TenantEnvelope): Promise<TenantContext | null> {
  const row = await authDb
    .prepare("select tier, db_binding as dbBinding from tenants where org_id = ?")
    .bind(envelope.orgId)
    .first<{ tier: string; dbBinding: string | null }>();
  const route = z.object({ tier: Tier, dbBinding: z.string().regex(/^TENANT_DB_[A-Z0-9_]+$/).nullable() }).safeParse(row);
  if (!route.success) return null;
  return { orgId: envelope.orgId, userId: envelope.userId, role: "member", requestId: envelope.requestId, ...route.data };
}
