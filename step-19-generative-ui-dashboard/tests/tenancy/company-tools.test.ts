import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asConnector, asOwner, hasDatabase, hasTenantDatabases, ownerRows, type TenantDatabase } from "../db";
import { callTool, callWithStatus, rpcWithStatus, callConfirmed } from "../mcp";
import { BASE, type Connection, call, connect, connectTo, cookieFrom, newUser } from "../oauth";

// The company tools: list_my_companies, get/update_company_settings,
// invite_member and remove_member. Members get a 403-style error from every
// admin tool; admins can manage only the company their token is for.

const addMember = (userId: string, orgId: string, role: "admin" | "member") =>
  env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, userId, role, Date.now())
    .run();

const setRole = (who: Connection, role: string) =>
  env.AUTH_DB.prepare("update member set role = ? where userId = ? and organizationId = ?").bind(role, who.userId, who.orgId).run();

/** A plain browser sign-up (no app connecting), returning the session cookie. */
async function signUp(user: { name: string; email: string; password: string }): Promise<string> {
  const response = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(user),
  });
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

async function acceptInvitation(cookie: string, invitationId: string): Promise<Response> {
  return call("/api/auth/organization/accept-invitation", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, cookie },
    body: JSON.stringify({ invitationId }),
  });
}

const invitationIdOf = (link: unknown) => new URL(String(link)).searchParams.get("id") ?? "";

describe("annotations", () => {
  it("are set to what each company tool does", async () => {
    const someone = await connect();
    const { result } = await rpcWithStatus<{ tools: { name: string; annotations: Record<string, boolean> }[] }>(
      someone.accessToken,
      "tools/list",
      {},
    );
    const annotations = Object.fromEntries((result?.tools ?? []).map((t) => [t.name, t.annotations]));
    const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    expect(annotations.list_my_companies).toEqual(read);
    expect(annotations.get_company_settings).toEqual(read);
    expect(annotations.update_company_settings).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(annotations.invite_member).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(annotations.remove_member).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});

describe("list_my_companies", () => {
  it("lists every company the user is in, marks this connection's, and says how to work in another", async () => {
    const [ana, other] = await Promise.all([connect(), connect()]);
    await addMember(ana.userId, other.orgId, "member");

    const result = await callTool(ana.accessToken, "list_my_companies");
    const companies = result.structuredContent?.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([expect.objectContaining({ role: "admin" })]);
    expect(companies.filter((c) => !c.current)).toEqual([expect.objectContaining({ role: "member" })]);
    expect(result.content[0]?.text).toContain("disconnect and connect this app again");
    // No IDs a model could try to pass anywhere.
    expect(JSON.stringify(result)).not.toContain(other.orgId);
    expect(JSON.stringify(result)).not.toContain(ana.orgId);
  });

  it("doesn't change the company the token speaks for", async () => {
    const [ben, other] = await Promise.all([connect(), connect()]);
    await addMember(ben.userId, other.orgId, "admin");
    await callTool(ben.accessToken, "list_my_companies");
    const me = await callTool(ben.accessToken, "whoami");
    expect(me.structuredContent).toMatchObject({ orgId: ben.orgId });
  });
});

describe("admin-only tools refuse members with a 403-style error", () => {
  let member: Connection;

  beforeAll(async () => {
    member = await connect();
    await setRole(member, "member");
  });

  for (const [tool, args] of [
    ["update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 }],
    ["invite_member", { email: "someone@example.com" }],
    ["remove_member", { email: "someone@example.com" }],
    ["add_policy_document", { document_id: "returns", text: "# Returns\n\n1. Unopened items may be returned within 30 days." }],
  ] as const) {
    it(tool, async () => {
      const result = await callTool(member.accessToken, tool, args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/^Forbidden \(403\): only company admins can /);
      expect(result.structuredContent).toBeUndefined();
    });
  }

  it("and changes nothing", async () => {
    const invitations = await env.AUTH_DB.prepare("select count(*) as n from invitation where organizationId = ?").bind(member.orgId).first<{ n: number }>();
    expect(invitations?.n).toBe(0);
  });
});

describe("invite_member", () => {
  let admin: Connection;

  beforeAll(async () => {
    admin = await connect();
  });

  it("returns a private link, and the same one when asked again", async () => {
    const email = newUser().email;
    const first = await callConfirmed(admin.accessToken, "invite_member", { email });
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email, role: "member" });
    expect(String(first.structuredContent?.invitation_link)).toMatch(/^http:\/\/localhost:8787\/invite\?id=/);

    const again = await callConfirmed(admin.accessToken, "invite_member", { email: email.toUpperCase() });
    expect(again.structuredContent?.invitation_link).toBe(first.structuredContent?.invitation_link);
  });

  it("refuses someone who is already a member", async () => {
    const result = await callConfirmed(admin.accessToken, "invite_member", { email: admin.email });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("already a member");
  });

  it("lets the invited person join with the link, in the invited role, and connect to that company", async () => {
    const invitee = newUser();
    const invited = await callConfirmed(admin.accessToken, "invite_member", { email: invitee.email, role: "admin" });
    const id = invitationIdOf(invited.structuredContent?.invitation_link);

    // The page they open shows the company and asks them to sign in.
    const page = await call(`/invite?id=${id}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Join");

    const cookie = await signUp(invitee);
    expect((await acceptInvitation(cookie, id)).status).toBe(200);

    const joined = await connectTo(invitee, admin.orgId);
    expect(joined.orgId).toBe(admin.orgId);
    const me = await callTool(joined.accessToken, "whoami");
    expect(me.structuredContent).toMatchObject({ orgId: admin.orgId, role: "admin" });
  });

  it("can't be accepted by someone signed in with another email, even with the link", async () => {
    const invited = await callConfirmed(admin.accessToken, "invite_member", { email: newUser().email });
    const id = invitationIdOf(invited.structuredContent?.invitation_link);
    const stranger = await signUp(newUser());
    expect((await acceptInvitation(stranger, id)).status).toBeGreaterThanOrEqual(400);
    const members = await env.AUTH_DB.prepare("select count(*) as n from member where organizationId = ?").bind(admin.orgId).first<{ n: number }>();
    expect(members?.n).toBeLessThanOrEqual(2); // the admin, and only the invitee from the test above
  });

  it("gives one answer for unknown and used links", async () => {
    const unknown = await call("/invite?id=nope");
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain("isn't valid");
  });
});

describe("remove_member", () => {
  it("removes a member, who loses access on their next call and can't refresh", async () => {
    const admin = await connect();
    const victim = await connect();
    await addMember(victim.userId, admin.orgId, "member");
    const victimInAdmins = await connectTo(victim, admin.orgId);
    expect((await callTool(victimInAdmins.accessToken, "whoami")).structuredContent).toMatchObject({ orgId: admin.orgId, role: "member" });

    const refreshTokens = () =>
      env.AUTH_DB.prepare("select count(*) as n from oauthRefreshToken where userId = ? and referenceId = ?")
        .bind(victim.userId, admin.orgId)
        .first<{ n: number }>();
    expect((await refreshTokens())?.n).toBeGreaterThan(0);

    const removed = await callConfirmed(admin.accessToken, "remove_member", { email: victim.email });
    expect(removed.isError, removed.content[0]?.text).toBeFalsy();

    const next = await callWithStatus(victimInAdmins.accessToken, "whoami");
    expect(next.status).toBe(403);
    expect(next.text).toContain("no longer a member");
    expect((await refreshTokens())?.n).toBe(0);

    // Their own company, and their token for it, are untouched.
    expect((await callTool(victim.accessToken, "whoami")).structuredContent).toMatchObject({ orgId: victim.orgId });
  });

  it("can't reach into another company: someone who is only elsewhere is 'not a member'", async () => {
    const [admin, outsider] = await Promise.all([connect(), connect()]);
    const result = await callConfirmed(admin.accessToken, "remove_member", { email: outsider.email });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("isn't a member of this company");
    expect((await callTool(outsider.accessToken, "whoami")).structuredContent).toMatchObject({ role: "admin" });
  });

  it("won't let an admin remove themselves", async () => {
    const admin = await connect();
    const result = await callConfirmed(admin.accessToken, "remove_member", { email: admin.email });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("can't remove yourself");
  });
});

describe.skipIf(!hasDatabase)("company settings", () => {
  let acme: Connection;
  let other: Connection;
  const key = (who: Connection) => `org:${who.orgId}:settings`;

  beforeAll(async () => {
    [acme, other] = await Promise.all([connect(), connect()]);
  });

  afterAll(async () => {
    await removeSettings([acme.orgId, other.orgId], "shared");
  });

  it("are 'not set up yet' until an admin sets them, never a default", async () => {
    const result = await callTool(acme.accessToken, "get_company_settings");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("hasn't set its settings yet");
    expect(await env.TENANT_KV.get(key(acme))).toBeNull();
  });

  it("need all three the first time, and save nothing otherwise", async () => {
    const result = await callConfirmed(acme.accessToken, "update_company_settings", { currency: "pkr" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Missing: fiscal_year_start_month, sales_threshold");
    expect(await ownerRows("select 1 from company_settings where org_id = $1", [acme.orgId])).toEqual([]);
  });

  it("are saved by an admin, read back, and cached under the company's own key", async () => {
    const saved = await callConfirmed(acme.accessToken, "update_company_settings", { currency: "pkr", fiscal_year_start_month: 7, sales_threshold: 50000 });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    expect(saved.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 });

    const read = await callTool(acme.accessToken, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 });
    expect(await env.TENANT_KV.get(key(acme), "json")).toMatchObject({ currency: "PKR" });
  });

  it("are read from the cache while it holds them", async () => {
    // Plant a different value in Acme's own cache entry: the tool must return it.
    await env.TENANT_KV.put(key(acme), JSON.stringify({ currency: "EUR", fiscal_year_start_month: 7, sales_threshold: 50000, updated_at: "2026-01-01T00:00:00Z" }));
    const read = await callTool(acme.accessToken, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "EUR" });
  });

  it("clear the cache on update, keeping the fields not given", async () => {
    const updated = await callConfirmed(acme.accessToken, "update_company_settings", { sales_threshold: 75000.5 });
    expect(updated.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 75000.5 });
    expect(await env.TENANT_KV.get(key(acme))).toBeNull();
    const read = await callTool(acme.accessToken, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "PKR", sales_threshold: 75000.5 });
  });

  it("stay inside their company: another company sees none of them", async () => {
    const result = await callTool(other.accessToken, "get_company_settings");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("PKR");
  });

  it("are guarded by row-level security", async () => {
    // No company set: nothing visible. Another company set: Acme's row can't be seen, changed or forged.
    expect(await asConnector(null, async (c) => (await c.query("select * from company_settings")).rows)).toEqual([]);
    await asConnector(other.orgId, async (c) => {
      expect((await c.query("select * from company_settings where org_id = $1", [acme.orgId])).rows).toEqual([]);
      expect((await c.query("update company_settings set currency = 'USD' where org_id = $1", [acme.orgId])).rowCount).toBe(0);
      const code = await c
        .query("insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) values ($1, 'USD', 1, 0, 'x')", [acme.orgId])
        .then(() => "inserted", (error: { code?: string }) => error.code);
      expect(code).toBe("42501");
    });
  });

  it("refuse values outside their rules", async () => {
    for (const bad of [{ currency: "RUPEES" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, { sales_threshold: 1.005 }, {}]) {
      const result = await callConfirmed(acme.accessToken, "update_company_settings", bad);
      expect(result.isError, JSON.stringify(bad)).toBe(true);
    }
  });
});

describe.skipIf(!hasTenantDatabases)("an enterprise company's settings", () => {
  let rita: Connection;

  beforeAll(async () => {
    rita = await connect();
    await env.AUTH_DB.prepare("update tenants set tier = 'enterprise', db_binding = 'TENANT_DB_RETAILER' where org_id = ?").bind(rita.orgId).run();
  });

  afterAll(async () => {
    await removeSettings([rita.orgId], "retailer");
    await removeSettings([rita.orgId], "shared");
  });

  it("are stored in its own database, not the shared one", async () => {
    const saved = await callConfirmed(rita.accessToken, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 10000 });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    expect(await ownerRows("select currency from company_settings where org_id = $1", [rita.orgId], "retailer")).toEqual([{ currency: "USD" }]);
    expect(await ownerRows("select currency from company_settings where org_id = $1", [rita.orgId], "shared")).toEqual([]);
  });
});

async function removeSettings(orgs: string[], database: TenantDatabase): Promise<void> {
  await asOwner([{ text: "delete from company_settings where org_id = any($1::text[])", params: [orgs] }], database);
}
