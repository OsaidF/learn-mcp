import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callWithStatus as call, rpcWithStatus } from "../../test/mcp";
import { type Connection, connect } from "../../test/oauth";

// The tenant context through /mcp: membership decides WHICH company's data a
// call may touch, the role decides WHAT it may do there, and the company comes
// only from the token. Each test tries to get around one of those rules and
// passes only if it can't. None needs the sales database.

async function setRole(who: Connection, orgId: string, role: string) {
  await env.AUTH_DB.prepare("update member set role = ? where userId = ? and organizationId = ?").bind(role, who.userId, orgId).run();
}

async function removeMember(who: Connection, orgId: string) {
  await env.AUTH_DB.prepare("delete from member where userId = ? and organizationId = ?").bind(who.userId, orgId).run();
}

async function addMember(who: Connection, orgId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, who.userId, role, Date.now())
    .run();
}

describe("a removed member's token", () => {
  it("works until the removal, then is refused on the very next call, for every tool", async () => {
    const dana = await connect();
    expect((await call(dana.accessToken, "list_company_members")).result?.isError).toBeFalsy();

    await removeMember(dana, dana.orgId);

    for (const tool of ["whoami", "list_company_members", "get_sales_summary"]) {
      const { status, text, result } = await call(dana.accessToken, tool);
      expect(status, tool).toBe(403);
      expect(text, tool).toContain("no longer a member");
      expect(result, tool).toBeUndefined();
    }
  });

  it("stays refused even if the user is a member of another company: a token speaks for one company", async () => {
    const [eli, other] = await Promise.all([connect(), connect()]);
    await addMember(eli, other.orgId, "admin");
    await removeMember(eli, eli.orgId);

    const { status } = await call(eli.accessToken, "whoami");
    expect(status).toBe(403);
    // The membership in the other company doesn't carry over: to work there,
    // Eli disconnects and connects again, choosing that company.
  });
});

describe("a demoted admin", () => {
  it("can use an admin tool, then is refused it on the next call with the same token", async () => {
    const fay = await connect();
    const before = await call(fay.accessToken, "list_company_members");
    expect(before.result?.isError).toBeFalsy();

    await setRole(fay, fay.orgId, "member");

    const after = await call(fay.accessToken, "list_company_members");
    // Still a member, so the call reaches the tool (membership), which refuses
    // it (role). A clear, recoverable tool error, not a 403 for the connection.
    expect(after.status).toBe(200);
    expect(after.result?.isError).toBe(true);
    expect(after.result?.content[0]?.text).toContain("Forbidden (403)");
    expect(after.result?.structuredContent).toBeUndefined();

    // Non-admin tools keep working, and report the new role.
    const me = await call(fay.accessToken, "whoami");
    expect(me.result?.structuredContent).toMatchObject({ orgId: fay.orgId, role: "member" });
  });

  it("gets the admin tool back on the next call after being promoted again", async () => {
    const gus = await connect();
    await setRole(gus, gus.orgId, "member");
    expect((await call(gus.accessToken, "list_company_members")).result?.isError).toBe(true);
    await setRole(gus, gus.orgId, "admin");
    expect((await call(gus.accessToken, "list_company_members")).result?.isError).toBeFalsy();
  });
});

describe("a tool argument that names another company", () => {
  let mine: Connection;
  let theirs: Connection;

  beforeAll(async () => {
    [mine, theirs] = await Promise.all([connect(), connect()]);
  });

  // Every spelling a model might try. The tools have no such arguments; the
  // company always comes from the token, whatever is sent.
  const otherCompanyArgs = (them: Connection) => ({
    org_id: them.orgId,
    orgId: them.orgId,
    organization_id: them.orgId,
    company_id: them.orgId,
    tenant_id: them.orgId,
    user_id: them.userId,
    userId: them.userId,
  });

  it("whoami still answers for the token's user and company", async () => {
    const { result } = await call(mine.accessToken, "whoami", otherCompanyArgs(theirs));
    expect(result?.structuredContent).toMatchObject({ userId: mine.userId, orgId: mine.orgId });
    expect(JSON.stringify(result)).not.toContain(theirs.orgId);
  });

  it("list_company_members still lists only the token's company", async () => {
    const { result } = await call(mine.accessToken, "list_company_members", otherCompanyArgs(theirs));
    expect(result?.isError).toBeFalsy();
    const members = result?.structuredContent?.members as { email: string }[];
    expect(members.map((m) => m.email)).toEqual([mine.email]);
    expect(JSON.stringify(result)).not.toContain(theirs.email);
  });

  it("no tool's input schema has a company or user field", async () => {
    const { result } = await rpcWithStatus<{ tools: { name: string; inputSchema: unknown }[] }>(mine.accessToken, "tools/list", {});
    const tools = result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      const names = propertyNames(tool.inputSchema);
      const forbidden = names.filter((name) => /org|company|tenant|user|member_?id/i.test(name));
      expect(forbidden, `${tool.name} takes ${forbidden.join(", ")}`).toEqual([]);
    }
  });
});

/** Every property name anywhere in a JSON Schema, including nested objects and array items. */
function propertyNames(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const names: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && value && typeof value === "object") names.push(...Object.keys(value));
    names.push(...propertyNames(value));
  }
  return names;
}
