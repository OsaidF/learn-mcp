import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/state/user-state";
import { userState } from "../src/state/user-state-stub";
import type { TenantContext } from "../src/tenant/context";
import { callTool, rpc } from "./mcp";
import { connect } from "./oauth";

// The per-user write rate limit (step 11): at most 20 write-tool calls per
// user per minute, counted in the user's UserState Durable Object. No Postgres
// needed: the limit is checked before any database work, so these always run.

/** A tenant context with fresh IDs, so no test sees another's (or an earlier run's) count. */
function freshTenant(orgId = `org_${crypto.randomUUID().slice(0, 8)}`): TenantContext {
  return {
    orgId,
    userId: `user_${crypto.randomUUID().slice(0, 8)}`,
    role: "owner",
    tier: "shared",
    dbBinding: null,
    requestId: crypto.randomUUID(),
  };
}

/** Uses up a user's whole allowance at `now`. */
async function exhaust(tenant: TenantContext, now: number): Promise<void> {
  for (let i = 0; i < WRITE_LIMIT; i++) {
    expect(await userState(tenant).checkWriteLimit(now)).toMatchObject({ allowed: true });
  }
}

describe("UserState.checkWriteLimit", () => {
  it("lets 20 write calls a minute through, then refuses the 21st and says when to retry", async () => {
    const tenant = freshTenant();
    const start = Date.now();
    for (let i = 0; i < WRITE_LIMIT; i++) {
      // One call a second: the oldest is at `start`.
      expect(await userState(tenant).checkWriteLimit(start + i * 1000)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 1 - i });
    }
    // 20 seconds in: the oldest call leaves the window 40 seconds from now.
    expect(await userState(tenant).checkWriteLimit(start + 20_000)).toEqual({ allowed: false, retryAfterSeconds: 40 });
  });

  it("doesn't count refused calls, and lets calls through again once old ones leave the window", async () => {
    const tenant = freshTenant();
    const start = Date.now();
    await exhaust(tenant, start);
    // Refused, and rounded up so the advice is never early...
    expect(await userState(tenant).checkWriteLimit(start + WRITE_WINDOW_MS - 1_000)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(await userState(tenant).checkWriteLimit(start + WRITE_WINDOW_MS - 500)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    // ...and once the minute has passed, the refusals above didn't use anything up.
    expect(await userState(tenant).checkWriteLimit(start + WRITE_WINDOW_MS)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });

  it("counts 25 calls arriving at once exactly: 20 through, 5 refused", async () => {
    const tenant = freshTenant();
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: 25 }, () => userState(tenant).checkWriteLimit(now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    expect(results.filter((r) => !r.allowed)).toHaveLength(5);
  });

  it("keeps a separate count per company and per user", async () => {
    const alice = freshTenant();
    const now = Date.now();
    await exhaust(alice, now);
    expect(await userState(alice).checkWriteLimit(now)).toMatchObject({ allowed: false });

    // The same user ID in another company, and a colleague in the same one, are untouched.
    const aliceElsewhere: TenantContext = { ...freshTenant(), userId: alice.userId };
    const bob: TenantContext = { ...freshTenant(alice.orgId) };
    expect(await userState(aliceElsewhere).checkWriteLimit(now)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 1 });
    expect(await userState(bob).checkWriteLimit(now)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });
});

describe("every write tool checks the limit first", () => {
  // Valid arguments for each write tool, so the call passes input validation
  // and reaches the handler, whose first step is the limit. A new write tool
  // without an entry here fails the test: add it, and make it check the limit.
  const validArgs: Record<string, Record<string, unknown>> = {
    update_company_settings: { currency: "USD" },
    update_company_playbook: { approvers: ["The owner"] },
    invite_member: { email: `invitee-${crypto.randomUUID()}@example.com` },
    remove_member: { email: "nobody@example.com" },
    change_plan: { plan: "pro" },
    record_stock_movement: { sku: "NONE-1", qty_delta: -1, reason: "sale", idempotency_key: crypto.randomUUID() },
    create_purchase_order: { supplier: "Nobody Ltd", lines: [{ sku: "NONE-1", qty: 1 }] },
    submit_purchase_order: { po_number: "PO-1" },
    approve_purchase_order: { po_number: "PO-1" },
    cancel_purchase_order: { po_number: "PO-1", reason: "Not needed" },
    receive_purchase_order: { po_number: "PO-1", lines: [{ sku: "NONE-1", qty: 1 }], receipt_key: "DN-1" },
    upsert_product: { sku: "NONE-1", name: "Nothing" },
    upsert_supplier: { name: "Nobody Ltd" },
    archive_product: { sku: "NONE-1" },
    start_import: { kind: "stock_count", csv: "sku,counted\nNONE-1,1" },
  };

  it("refuses every write tool with a recoverable 429 once the user is over the limit, and keeps read-only tools working", async () => {
    const me = await connect();
    // The connected user's own object, named exactly as the tools name it.
    const tenant: TenantContext = { ...freshTenant(me.orgId), userId: me.userId };
    await exhaust(tenant, Date.now());

    const { result } = await rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>(me.accessToken, "tools/list", {});
    const writeTools = (result?.tools ?? []).filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name);
    expect(writeTools.sort()).toEqual(Object.keys(validArgs).sort());

    for (const tool of writeTools) {
      const response = await callTool(me.accessToken, tool, validArgs[tool]!);
      expect(response.isError, tool).toBe(true);
      const text = response.content[0]?.text ?? "";
      expect(text, tool).toContain("Rate limit reached (429)");
      expect(text, tool).toMatch(/Try again in \d+ seconds?/);
      expect(text, tool).toContain(`${tool} did nothing`);
    }

    // Nothing was done: the refused invite_member left no invitation.
    const invited = await env.AUTH_DB.prepare("select count(*) as n from invitation where organizationId = ?").bind(me.orgId).first<{ n: number }>();
    expect(invited?.n).toBe(0);
    // Read-only tools never count against the limit.
    const whoami = await callTool(me.accessToken, "whoami");
    expect(whoami.isError).toBeFalsy();
  });
});
