import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/names";
import type { UserState } from "./user-state";

/**
 * The signed-in user's own UserState object: the ONLY way code reaches one.
 *
 * The name is org:<orgId>:user:<userId> (tenantObjectName, step 7), built from
 * the tenant context that /mcp resolved from the verified token and the
 * membership check in D1. It takes nothing else, so no tool argument, header
 * or text the model writes can ever choose the object:
 * - A name from tool input would let a caller open someone else's rate limits and
 *   spend their rate limit just by typing their ID.
 * - The company is part of the name because a user can belong to several
 *   companies: their Acme subscriptions must never turn up while they work for Globex.
 *
 * getByName always reaches the same single object for the same name, wherever
 * the request is served, and creates it on first use. It returns a stub at
 * once; nothing is sent until a method is called on it.
 */
export function userState(tenant: TenantContext): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant, "user"));
}
