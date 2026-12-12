import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVENTS_EXTENSION } from "../../src/events/catalog";
import { encodeCursor } from "../../src/events/log";
import { tenantKey, tenantObjectName } from "../../src/tenant/names";
import type { TenantContext } from "../../src/tenant/context";
import { asConnector, asOwner, hasDatabase, ownerRows } from "../db";
import { callConfirmed, callTool, rpc2026 } from "../mcp";
import { type Connection, connect } from "../oauth";

// CROSS-TENANT SUITE (AGENTS.md "Multi-tenancy", "Proof"). Two companies,
// Acme and Bolt, each with its own owner, and each with data planted in every
// place Stockroom Inventory keeps company data so far: settings (Neon + KV
// cache), the playbook skill, the event log, the audit log, members and the
// plan. Every check asks, as Bolt, for something of Acme's, through the same
// paths a client uses, and expects nothing of Acme's to come back. A leak here
// fails the step outright, so a new company table or tool gets a case here.
//
// No tool, resource or method takes a company ID: the company always comes
// from the verified token. So "asking for Acme's data" means using Bolt's
// token everywhere Acme's data might show up, and guessing Acme's IDs where
// an ID is an input (event cursors, member emails).

const MARK = "ACME-PRIVATE";

let acme: Connection;
let bolt: Connection;
const acmeEventId = `evt_${crypto.randomUUID().replace(/-/g, "")}`;

const tenantOf = (who: Connection): TenantContext => ({
  orgId: who.orgId,
  userId: who.userId,
  role: "owner",
  tier: "shared",
  dbBinding: null,
  requestId: crypto.randomUUID(),
});

beforeAll(async () => {
  [acme, bolt] = await Promise.all([connect(), connect()]);
  if (!hasDatabase) return;
  // Acme's settings and playbook, through the tools (and their confirmations).
  const settings = await callConfirmed(acme.accessToken, "update_company_settings", { currency: "PKR", adjustment_threshold: 42 });
  expect(settings.isError, settings.content[0]?.text).toBeFalsy();
  const playbook = await callConfirmed(acme.accessToken, "update_company_playbook", { approvers: [`${MARK}: Ali approves every order`] });
  expect(playbook.isError, playbook.content[0]?.text).toBeFalsy();
  // One of Acme's events, straight into the log.
  await asOwner([
    {
      text: "insert into events (org_id, seq, event_id, name, data) values ($1, 1, $2, 'po.approved', $3::jsonb)",
      params: [acme.orgId, acmeEventId, JSON.stringify({ poNumber: "PO-4242", supplierName: `${MARK} Supplies`, total: 99, currency: "PKR" })],
    },
  ]);
});

afterAll(async () => {
  if (!hasDatabase) return;
  const orgs = [acme.orgId, bolt.orgId];
  await asOwner(
    ["events", "event_subscriptions", "company_settings", "company_playbook"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
  );
});

describe.skipIf(!hasDatabase)("Bolt sees none of Acme's data", () => {
  it("settings: Bolt's company has none, and Bolt's answer holds nothing of Acme's", async () => {
    const acmes = await callTool(acme.accessToken, "get_company_settings");
    expect(acmes.structuredContent).toMatchObject({ currency: "PKR", adjustment_threshold: 42 });
    const bolts = await callTool(bolt.accessToken, "get_company_settings");
    expect(bolts.isError).toBe(true);
    expect(JSON.stringify(bolts)).not.toMatch(/PKR|"adjustment_threshold":42/);
  });

  it("settings: Bolt's update writes Bolt's row only, and leaves Acme's untouched", async () => {
    const saved = await callConfirmed(bolt.accessToken, "update_company_settings", { currency: "EUR", adjustment_threshold: 7 });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    const rows = await ownerRows("select org_id, currency from company_settings where org_id = any($1::text[]) order by currency", [[acme.orgId, bolt.orgId]]);
    expect(rows).toEqual([
      { org_id: bolt.orgId, currency: "EUR" },
      { org_id: acme.orgId, currency: "PKR" },
    ]);
  });

  it("settings cache: each company's KV entry is under its own org: key", async () => {
    await callTool(acme.accessToken, "get_company_settings");
    await callTool(bolt.accessToken, "get_company_settings");
    expect(await env.TENANT_KV.get(`org:${acme.orgId}:settings`, "json")).toMatchObject({ currency: "PKR" });
    expect(await env.TENANT_KV.get(`org:${bolt.orgId}:settings`, "json")).toMatchObject({ currency: "EUR" });
  });

  it("playbook skill: not listed, served or readable for Bolt, by any of the three ways", async () => {
    const uri = "skill://stockroom/company-playbook/SKILL.md";
    const list = await rpc2026(bolt.accessToken, "skills/list");
    const get = await rpc2026(bolt.accessToken, "skills/get", { uri });
    const read = await rpc2026(bolt.accessToken, "resources/read", { uri });
    for (const answer of [list, get, read]) expect(JSON.stringify(answer)).not.toContain(MARK);
    // ...while Acme gets its own.
    expect(JSON.stringify(await rpc2026(acme.accessToken, "resources/read", { uri }))).toContain(MARK);
  });

  it("events: list_recent_events and events/poll (even from cursor 0) return Bolt's log only", async () => {
    const acmes = await callTool(acme.accessToken, "list_recent_events");
    expect(JSON.stringify(acmes)).toContain("PO-4242");

    const listed = await callTool(bolt.accessToken, "list_recent_events");
    expect(listed.isError, listed.content[0]?.text).toBeFalsy();
    expect(JSON.stringify(listed)).not.toMatch(/PO-4242|ACME-PRIVATE/);

    // A cursor is a position in the caller's own log: from the very start of
    // Bolt's log there is still nothing of Acme's.
    const polled = await rpc2026(
      bolt.accessToken,
      "events/poll",
      { name: "po.approved", arguments: {}, cursor: encodeCursor(0) },
      { extensions: { [EVENTS_EXTENSION]: {} } },
    );
    expect(polled.error, JSON.stringify(polled.error)).toBeUndefined();
    expect(JSON.stringify(polled.result)).not.toMatch(/PO-4242|ACME-PRIVATE/);
    expect(JSON.stringify(polled.result)).not.toContain(acmeEventId);
  });

  it("audit log: as the connector with Bolt's company set, Acme's rows don't exist", async () => {
    await callTool(acme.accessToken, "whoami");
    // Acme's row is written after the answer; wait until the owner can see it.
    let seen = 0;
    for (let i = 0; i < 20 && seen === 0; i++) {
      seen = (await ownerRows("select 1 from audit_log where org_id = $1 limit 1", [acme.orgId])).length;
      if (seen === 0) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(seen).toBe(1);
    const visible = await asConnector(bolt.orgId, async (c) => (await c.query("select org_id from audit_log where org_id = $1", [acme.orgId])).rows);
    expect(visible).toEqual([]);
  });

  it("row-level security: Bolt's transaction can't read, change or forge any of Acme's rows", async () => {
    await asConnector(bolt.orgId, async (c) => {
      for (const table of ["company_settings", "company_playbook", "events"]) {
        expect((await c.query(`select * from ${table} where org_id = $1`, [acme.orgId])).rows, table).toEqual([]);
      }
      expect((await c.query("update company_settings set currency = 'USD' where org_id = $1", [acme.orgId])).rowCount).toBe(0);
      expect((await c.query("delete from events where org_id = $1", [acme.orgId])).rowCount).toBe(0);
      const forged = await c
        .query("insert into events (org_id, seq, event_id, name, data) values ($1, 99, $2, 'stock.low', '{}'::jsonb)", [
          acme.orgId,
          `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        ])
        .then(() => "inserted", (error: { code?: string }) => error.code);
      expect(forged).toBe("42501");
    });
    expect(await ownerRows("select currency from company_settings where org_id = $1", [acme.orgId])).toEqual([{ currency: "PKR" }]);
  });
});

describe("Bolt can't reach Acme's people or plan", () => {
  it("members: Bolt's owner lists only Bolt's members, and can't remove Acme's owner", async () => {
    const listed = await callTool(bolt.accessToken, "list_company_members");
    expect(listed.isError, listed.content[0]?.text).toBeFalsy();
    expect(JSON.stringify(listed)).not.toContain(acme.email);

    const removed = await callConfirmed(bolt.accessToken, "remove_member", { email: acme.email });
    expect(removed.isError).toBe(true);
    const still = await env.AUTH_DB.prepare("select role from member where userId = ? and organizationId = ?").bind(acme.userId, acme.orgId).first<{ role: string }>();
    expect(still?.role).toBe("owner");
  });

  it("whoami: each token speaks for its own company only", async () => {
    expect((await callTool(acme.accessToken, "whoami")).structuredContent).toMatchObject({ orgId: acme.orgId });
    const bolts = await callTool(bolt.accessToken, "whoami");
    expect(bolts.structuredContent).toMatchObject({ orgId: bolt.orgId });
    expect(JSON.stringify(bolts)).not.toContain(acme.orgId);
  });

  it("plan: each company's usage is counted in its own Durable Object", async () => {
    const before = (await callTool(bolt.accessToken, "get_my_plan")).structuredContent as { usage?: unknown };
    for (let i = 0; i < 3; i++) await callTool(acme.accessToken, "list_company_members");
    const after = (await callTool(bolt.accessToken, "get_my_plan")).structuredContent as { usage?: unknown };
    expect(after?.usage).toEqual(before?.usage);
  });
});

describe("names: every key and object is built from the verified company", () => {
  it("KV keys and Durable Object names differ between the companies and start with org:<orgId>", () => {
    const [a, b] = [tenantOf(acme), tenantOf(bolt)];
    expect(tenantKey(a, "settings")).toBe(`org:${acme.orgId}:settings`);
    expect(tenantKey(a, "playbook")).not.toBe(tenantKey(b, "playbook"));
    expect(tenantObjectName(a)).toBe(`org:${acme.orgId}:user:${acme.userId}`);
    expect(tenantObjectName(a, "company")).toBe(`org:${acme.orgId}`);
    expect(tenantObjectName(a, "company")).not.toBe(tenantObjectName(b, "company"));
  });
});
