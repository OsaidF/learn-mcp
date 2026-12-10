import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS } from "../../src/state/user-state";
import { userState } from "../../src/state/user-state-stub";
import type { TenantContext } from "../../src/tenant/context";

// The clean-up alarm (step 11): a draft nobody has changed for 24 hours is
// thrown away. No Postgres needed: the draft lives only in the UserState object.

const HOUR = 60 * 60 * 1000;

function freshTenant(): TenantContext {
  return {
    orgId: `org_${crypto.randomUUID().slice(0, 8)}`,
    userId: `user_${crypto.randomUUID().slice(0, 8)}`,
    role: "member",
    tier: "shared",
    dbBinding: null,
    requestId: crypto.randomUUID(),
  };
}

const anOrder = { customer: "Harbor Lane Café", items: [{ product: "Espresso Beans 1kg", quantity: 10 }] };

/** When the object's alarm is set for (null if none). */
function alarmOf(tenant: TenantContext): Promise<number | null> {
  return runInDurableObject(userState(tenant), (_instance, state) => state.storage.getAlarm());
}

/** Pretends the draft was last changed `ago` ms ago, as if time had passed. */
function lastChanged(tenant: TenantContext, ago: number): Promise<void> {
  return runInDurableObject(userState(tenant), (_instance, state) => {
    state.storage.sql.exec("UPDATE draft SET updated_at = ? WHERE id = 1", Date.now() - ago);
  });
}

describe("UserState's clean-up alarm", () => {
  it("is set for 24 hours after each change to the draft", async () => {
    const tenant = freshTenant();
    const now = Date.now();
    await userState(tenant).addToDraft(anOrder, now);
    expect(await alarmOf(tenant)).toBe(now + DRAFT_TTL_MS);

    // A later change pushes it back.
    await userState(tenant).addToDraft({ items: [{ product: "Paper Filters", quantity: 2 }] }, now + HOUR);
    expect(await alarmOf(tenant)).toBe(now + HOUR + DRAFT_TTL_MS);
  });

  it("throws away a draft untouched for 24 hours, and sets no further alarm", async () => {
    const tenant = freshTenant();
    await userState(tenant).addToDraft(anOrder, Date.now());
    await lastChanged(tenant, 25 * HOUR);

    expect(await runDurableObjectAlarm(userState(tenant))).toBe(true);
    expect(await userState(tenant).getDraft()).toBeNull();
    expect(await alarmOf(tenant)).toBeNull();
  });

  it("keeps a draft changed less than 24 hours ago, and re-arms for 24 hours after that change", async () => {
    const tenant = freshTenant();
    await userState(tenant).addToDraft(anOrder, Date.now());
    await lastChanged(tenant, 2 * HOUR);
    const changedAt = Date.parse((await userState(tenant).getDraft())!.updated_at!);

    // An early or repeated delivery: the draft is still fresh.
    expect(await runDurableObjectAlarm(userState(tenant))).toBe(true);
    expect((await userState(tenant).getDraft())?.lines).toEqual(anOrder.items);
    expect(await alarmOf(tenant)).toBe(changedAt + DRAFT_TTL_MS);
  });

  it("is safe to run again after it has cleaned up (alarms arrive at least once)", async () => {
    const tenant = freshTenant();
    await userState(tenant).addToDraft(anOrder, Date.now());
    await lastChanged(tenant, 25 * HOUR);
    await runDurableObjectAlarm(userState(tenant));

    // A second delivery: run the handler directly, as the runtime would.
    await runInDurableObject(userState(tenant), (instance) => instance.alarm());
    expect(await userState(tenant).getDraft()).toBeNull();
    expect(await alarmOf(tenant)).toBeNull();
  });

  it("never throws away a draft while it is being submitted", async () => {
    const tenant = freshTenant();
    await userState(tenant).addToDraft(anOrder, Date.now());
    await lastChanged(tenant, 25 * HOUR);
    const draft = (await userState(tenant).getDraft())!;
    expect(await userState(tenant).claimForSubmit(draft.version, Date.now())).toEqual({ status: "claimed" });

    await runDurableObjectAlarm(userState(tenant));
    expect(await userState(tenant).getDraft()).not.toBeNull();
    // It looks again when the submit's hold runs out.
    expect(await alarmOf(tenant)).toBeGreaterThan(Date.now());
  });

  it("is cancelled when the draft is cleared or submitted", async () => {
    const cleared = freshTenant();
    await userState(cleared).addToDraft(anOrder, Date.now());
    await userState(cleared).clearDraft(Date.now());
    expect(await alarmOf(cleared)).toBeNull();

    const submitted = freshTenant();
    await userState(submitted).addToDraft(anOrder, Date.now());
    const draft = (await userState(submitted).getDraft())!;
    await userState(submitted).claimForSubmit(draft.version, Date.now());
    expect(await userState(submitted).finishSubmit(draft.version)).toBe(true);
    expect(await alarmOf(submitted)).toBeNull();
  });
});
