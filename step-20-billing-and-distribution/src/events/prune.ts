import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { serviceIdentity } from "../tenant/service";
import { pruneCompany } from "./log";
import { log } from "../observability/log";

// The daily clean-up of the event log (the Worker's scheduled() handler, run
// by the cron in wrangler.jsonc). No person is behind it, so it runs as the
// events service's own identity, one company at a time: each company's rows
// are deleted inside that company's own transaction (forTenant), under
// row-level security, in whichever database the tenant router picks for it.
//
// What goes: events older than 30 days (except each company's newest, which
// numbering continues from) and webhook subscriptions nobody refreshed.

/** The user ID the clean-up acts as. Not a real user: it only ever deletes old event rows. */
const SERVICE_USER = "service-events-prune";

export async function pruneEvents(authDb: D1Database): Promise<void> {
  const { results } = await authDb.prepare("select org_id from tenants order by org_id").all<{ org_id: string }>();
  for (const { org_id: orgId } of results) {
    const requestId = crypto.randomUUID();
    try {
      const service = await serviceIdentity(authDb, { orgId, userId: SERVICE_USER, requestId });
      if (!service) continue;
      const removed = await forTenant(service, "write", pruneCompany);
      if (removed.events > 0 || removed.subscriptions > 0) {
        log.info("events: clean-up", { actor: "service:events", orgId, requestId, ...removed });
      }
    } catch (error) {
      // One company's database being down must not stop the others' clean-up.
      log.error("events: clean-up failed for a company", { orgId, requestId, ...describeForLog(error) });
    }
  }
}
