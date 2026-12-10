import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TenantContext } from "../../src/tenant/context";
import { userState } from "../../src/state/user-state-stub";

// Which UserState object a request reaches (step 11). The object's name is
// the only thing that decides whose state it is, so these tests check that the
// name, built by userState() from the tenant context, never lets two
// companies, or two users, share one. They need no Postgres, so they always run.
//
// The IDs get a random suffix, so a re-run never finds an object (and its
// stored data) left over from an earlier run.

const run = crypto.randomUUID().slice(0, 8);

const acmeAlice: TenantContext = {
  orgId: `acmeOrg_${run}`,
  userId: `userAlice_${run}`,
  role: "member",
  tier: "shared",
  dbBinding: null,
  requestId: crypto.randomUUID(),
};
// The SAME user ID, signed in to another company: a user can belong to several.
const globexAlice: TenantContext = { ...acmeAlice, orgId: `globexOrg_${run}`, requestId: crypto.randomUUID() };
// Another user in the same company.
const acmeBob: TenantContext = { ...acmeAlice, userId: `userBob_${run}`, requestId: crypto.randomUUID() };

/** Puts a marker straight into an object's own storage, as later methods will put a draft. */
function mark(tenant: TenantContext, value: string): Promise<void> {
  return runInDurableObject(userState(tenant), (_instance, state) => {
    state.storage.kv.put("marker", value);
  });
}

/** Reads the marker back from an object's storage (undefined if it has none). */
function readMark(tenant: TenantContext): Promise<string | undefined> {
  return runInDurableObject(userState(tenant), (_instance, state) => state.storage.kv.get<string>("marker"));
}

describe("UserState: one object per company and user", () => {
  it("names the object org:<orgId>:user:<userId>, from the tenant context alone", () => {
    const expected = env.USER_STATE.idFromName(`org:${acmeAlice.orgId}:user:${acmeAlice.userId}`);
    expect(userState(acmeAlice).id.equals(expected)).toBe(true);
  });

  it("reaches the same object on every call for the same company and user", async () => {
    await mark(acmeAlice, "acme-alice");
    // A fresh stub, as the next request (on any isolate, anywhere) would make.
    expect(await readMark({ ...acmeAlice, requestId: crypto.randomUUID() })).toBe("acme-alice");
  });

  it("never gives the same user ID in two companies the same object", async () => {
    expect(userState(acmeAlice).id.equals(userState(globexAlice).id)).toBe(false);

    await mark(acmeAlice, "acme-alice");
    await mark(globexAlice, "globex-alice");

    // Each company's object kept only its own data, in both directions.
    expect(await readMark(acmeAlice)).toBe("acme-alice");
    expect(await readMark(globexAlice)).toBe("globex-alice");
  });

  it("starts a user's object empty in a company where they have stored nothing", async () => {
    await mark(acmeAlice, "acme-alice");
    const freshCompany: TenantContext = { ...acmeAlice, orgId: `initechOrg_${run}` };
    expect(await readMark(freshCompany)).toBeUndefined();
  });

  it("never gives two users in one company the same object", async () => {
    expect(userState(acmeAlice).id.equals(userState(acmeBob).id)).toBe(false);

    await mark(acmeAlice, "acme-alice");
    expect(await readMark(acmeBob)).toBeUndefined();
  });
});
