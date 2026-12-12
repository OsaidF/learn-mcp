import { env } from "cloudflare:workers";
import type { TenantContext } from "./context";

/**
 * The tenant router: the ONE place that turns a tenant context into a
 * database (TENANCY.md, sections 3 and 5.2). forTenant (src/db/tenant.ts) asks
 * it for a Hyperdrive binding; no tool ever sees a tier or a binding.
 *
 * - shared tier     -> HYPERDRIVE, the shared tables on the environment's branch,
 *                      kept apart by row-level security.
 * - enterprise tier -> the company's own Hyperdrive config, pointing at its own
 *                      Neon project, with the same migrations, the same
 *                      connector role and the same row-level security.
 *
 * Both get the same treatment after this: one transaction, the company set
 * for that transaction only.
 */

/**
 * Every dedicated database this Worker may route to. A binding name read from
 * the tenants catalog must be in this list, so a bad catalog row can never
 * send a company to an arbitrary binding (say, the auth database). Typed
 * against Env, so a name here that isn't bound in wrangler.jsonc fails the
 * type-check. Add one line per enterprise company.
 */
const DEDICATED_DATABASES = [
  // Harbor Foods: its contract requires its own database (NOTES.md, Extras: Enterprise tier).
  "TENANT_DB_HARBOR",
] as const satisfies readonly (keyof Env)[];
type DedicatedDatabase = (typeof DEDICATED_DATABASES)[number];

/** The catalog sends this company somewhere this Worker can't (or mustn't) go. */
export class TenantRoutingError extends Error {}

export function databaseFor(tenant: Pick<TenantContext, "tier" | "dbBinding">): Hyperdrive | undefined {
  if (tenant.tier === "shared") {
    // A shared company that names a database is a broken catalog row: refuse
    // it rather than pick one of the two.
    if (tenant.dbBinding !== null) throw new TenantRoutingError("A shared-tier company must not name a dedicated database.");
    return env.HYPERDRIVE;
  }
  if (!isDedicatedDatabase(tenant.dbBinding)) {
    // Never fall back to the shared database: an enterprise company's data
    // must not be read from, or written to, the shared tables.
    throw new TenantRoutingError(`No dedicated database binding is configured for this enterprise company.`);
  }
  return env[tenant.dbBinding];
}

function isDedicatedDatabase(name: string | null): name is DedicatedDatabase {
  return (DEDICATED_DATABASES as readonly (string | null)[]).includes(name);
}
