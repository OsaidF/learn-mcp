import { describe, expect, it } from "vitest";
import { hasRole, type TenantContext } from "../../src/tenant/context";
import { TenantEnvelope, tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant/names";

// Unit tests for the tenant-scoped name helpers. Every later step builds KV
// keys, Durable Object names and background messages with these, so two
// companies (or two users) must never get the same name.

const acme: TenantContext = {
  orgId: "acmeOrg123",
  userId: "userAlice1",
  role: "admin",
  tier: "shared",
  dbBinding: null,
  requestId: "6f1c1c1e-6a7b-4c1d-9d1e-1f2a3b4c5d6e",
};
const globex: TenantContext = { ...acme, orgId: "globexOrg456", userId: "userBob22", role: "member" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(acme, "settings")).toBe("org:acmeOrg123:settings");
    expect(tenantKey(acme, "cache", "top_products", "2026-12")).toBe("org:acmeOrg123:cache:top_products:2026-12");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(acme, "settings")).not.toBe(tenantKey(globex, "settings"));
  });

  it("refuses a part that could pose as a deeper key or another company", () => {
    expect(() => tenantKey(acme, "settings:user:userBob22")).toThrow();
    expect(() => tenantKey(acme, "x", "org:globexOrg456:settings")).toThrow();
  });

  it("refuses empty, spaced and non-ASCII parts", () => {
    expect(() => tenantKey(acme, "")).toThrow();
    expect(() => tenantKey(acme, "my settings")).toThrow();
    expect(() => tenantKey(acme, "café")).toThrow();
    expect(() => tenantKey(acme, "../settings")).toThrow();
  });

  it("refuses a key with no parts after the company", () => {
    // Typed to need one part; the runtime check catches a cast or a spread of [].
    expect(() => (tenantKey as (t: TenantContext, ...p: string[]) => string)(acme)).toThrow();
  });

  it("refuses a key past Workers KV's 512-byte limit", () => {
    const part = "a".repeat(128);
    expect(() => tenantKey(acme, part, part, part, part)).toThrow(/512 bytes/);
  });
});

describe("tenantObjectName", () => {
  it("names per-user objects by company and user", () => {
    expect(tenantObjectName(acme)).toBe("org:acmeOrg123:user:userAlice1");
    expect(tenantObjectName(acme, "user")).toBe("org:acmeOrg123:user:userAlice1");
  });

  it("names company-wide objects by company alone", () => {
    expect(tenantObjectName(acme, "company")).toBe("org:acmeOrg123");
  });

  it("never gives the same user ID in two companies the same object", () => {
    const sameUserElsewhere: TenantContext = { ...globex, userId: acme.userId };
    expect(tenantObjectName(acme)).not.toBe(tenantObjectName(sameUserElsewhere));
  });

  it("doesn't let a company-wide name collide with a user's", () => {
    expect(tenantObjectName(acme, "company")).not.toBe(tenantObjectName(acme, "user"));
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request, and nothing else (no role)", () => {
    const envelope = tenantEnvelope(acme);
    expect(envelope).toEqual({ orgId: "acmeOrg123", userId: "userAlice1", requestId: acme.requestId });
    expect(envelope).not.toHaveProperty("role");
    expect(envelope).not.toHaveProperty("tier");
    expect(envelope).not.toHaveProperty("dbBinding");
  });

  it("survives a round trip through JSON, as a queue message or Workflow param would", () => {
    const received = TenantEnvelope.parse(JSON.parse(JSON.stringify(tenantEnvelope(acme))));
    expect(received).toEqual(tenantEnvelope(acme));
  });

  it("refuses a message without a company, user or request ID", () => {
    const envelope = tenantEnvelope(acme);
    for (const field of ["orgId", "userId", "requestId"] as const) {
      const { [field]: _dropped, ...rest } = envelope;
      expect(TenantEnvelope.safeParse(rest).success, field).toBe(false);
    }
  });

  it("refuses IDs that could break the names built from them", () => {
    expect(TenantEnvelope.safeParse({ ...tenantEnvelope(acme), orgId: "acme:user:x" }).success).toBe(false);
    expect(TenantEnvelope.safeParse({ ...tenantEnvelope(acme), requestId: "not-a-uuid" }).success).toBe(false);
  });
});

describe("hasRole", () => {
  it("lets admins do admin and member things, and members only member things", () => {
    expect(hasRole(acme, "admin")).toBe(true);
    expect(hasRole(acme, "member")).toBe(true);
    expect(hasRole(globex, "admin")).toBe(false);
    expect(hasRole(globex, "member")).toBe(true);
  });
});
