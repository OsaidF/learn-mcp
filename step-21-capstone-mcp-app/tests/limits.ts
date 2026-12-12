import { runInDurableObject } from "cloudflare:test";
import { userState } from "../src/state/user-state-stub";
import type { TenantContext } from "../src/tenant/context";
import type { Connection } from "./oauth";

/**
 * Forgets a user's recent calls (the per-user write limit and the step 16
 * read, search and request limits), in their own company's Durable Object.
 *
 * For suites that test something else (isolation) through many write calls by
 * the same user. Against Neon each call takes about a second, so they stay
 * under 20 writes a minute; against CI's local Postgres they don't, and a
 * 429 would hide what the test is checking. The limits themselves are tested
 * in tests/audit-and-limits.test.ts and tests/unit/tenant-user-state.test.ts.
 */
export async function resetCallLimits(who: Connection): Promise<void> {
  const tenant: TenantContext = { orgId: who.orgId, userId: who.userId, role: "owner", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() };
  await runInDurableObject(userState(tenant), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM write_call");
    state.storage.sql.exec("DELETE FROM call_stamp");
  });
}
