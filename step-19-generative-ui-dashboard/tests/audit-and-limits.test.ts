import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { argNamesOf, outcomeOf } from "../src/audit/audit";
import { CALL_LIMITS, type CallBucket } from "../src/state/user-state";
import { userState } from "../src/state/user-state-stub";
import type { TenantContext } from "../src/tenant/context";
import { asConnector, errorCode, hasDatabase, ownerRows } from "./db";
import { callTool, callWithStatus } from "./mcp";
import { type Connection, connect, connectTo } from "./oauth";

// Step 16, prompt 6: the audit log of tool calls, the per-user read, search
// and request limits, and no secret in logs, errors or tool results.

const tenantOf = (who: Connection): TenantContext => ({
  orgId: who.orgId,
  userId: who.userId,
  role: "admin",
  tier: "shared",
  dbBinding: null,
  requestId: crypto.randomUUID(),
});

/** Uses up a user's whole allowance in one bucket, now. */
async function exhaust(who: Connection, bucket: CallBucket): Promise<void> {
  const stub = userState(tenantOf(who));
  const now = Date.now();
  for (let i = 0; i < CALL_LIMITS[bucket].limit; i++) await stub.checkCallLimit(bucket, now);
  expect((await stub.checkCallLimit(bucket, now)).allowed).toBe(false);
}

/** The audit rows for a company, polled: they are written just after the answer (waitUntil). */
async function auditRows(orgId: string, atLeast: number): Promise<Record<string, unknown>[]> {
  const until = Date.now() + 20_000;
  for (;;) {
    const rows = await ownerRows("select * from audit_log where org_id = $1 order by at", [orgId]);
    if (rows.length >= atLeast || Date.now() > until) return rows;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe("how an audit entry is classified (no database)", () => {
  it("tells ok, errors, refusals, limits, confirmations and tasks apart from the result alone", () => {
    const err = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
    expect(outcomeOf({ content: [] })).toBe("ok");
    expect(outcomeOf(err("The database didn't respond"))).toBe("error");
    expect(outcomeOf(err("Forbidden (403): only company admins can..."))).toBe("refused");
    expect(outcomeOf(err("Refused: this confirmation was already used"))).toBe("refused");
    expect(outcomeOf(err("Rate limit reached (429): ..."))).toBe("rate_limited");
    expect(outcomeOf(err("Not done yet: remove_member needs..."))).toBe("confirm_asked");
    expect(outcomeOf({ resultType: "input_required" })).toBe("confirm_asked");
    expect(outcomeOf({ resultType: "task" })).toBe("task");
  });

  it("keeps argument NAMES only, never values", () => {
    expect(argNamesOf({ email: "someone@example.com", confirmation_token: "rs1.secret", note: "x" })).toEqual(["confirmation_token", "email", "note"]);
    expect(argNamesOf(undefined)).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)("the audit log", () => {
  it("records each call: user, client, tool, time, outcome, argument names, and nothing of the values", async () => {
    const [admin, member] = await Promise.all([connect(), connect()]);
    await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), admin.orgId, member.userId, Date.now())
      .run();
    const memberHere = await connectTo(member, admin.orgId);
    const MARK = "Audit-Private-Customer-Name";

    await callTool(admin.accessToken, "whoami");
    await callTool(admin.accessToken, "list_orders", { customer: MARK });
    await callTool(admin.accessToken, "remove_member", { email: member.email }); // asks to confirm
    await callTool(memberHere.accessToken, "remove_member", { email: admin.email }); // refused: not an admin

    const rows = await auditRows(admin.orgId, 4);
    const summary = rows.map((r) => [r.tool, r.outcome, r.user_id, r.arg_names]);
    expect(summary).toEqual(
      expect.arrayContaining([
        ["whoami", "ok", admin.userId, []],
        // The arguments after validation, so defaults (limit) are listed too.
        ["list_orders", "ok", admin.userId, ["customer", "limit"]],
        ["remove_member", "confirm_asked", admin.userId, ["email"]],
        ["remove_member", "refused", member.userId, ["email"]],
      ]),
    );
    for (const row of rows) {
      expect(row.client_id).toEqual(expect.any(String));
      expect(row.request_id).toEqual(expect.any(String));
      expect(Number(row.duration_ms)).toBeGreaterThanOrEqual(0);
    }
    // No argument value, email or name anywhere in the rows.
    const all = JSON.stringify(rows);
    for (const value of [MARK, member.email, admin.email]) expect(all).not.toContain(value);
  });

  it("is append-only for the app, and each company sees only its own rows", async () => {
    const [a, b] = await Promise.all([connect(), connect()]);
    await callTool(a.accessToken, "whoami");
    await auditRows(a.orgId, 1);
    // The connector role (the Worker's) can't change or delete history, even for its own company.
    expect(await asConnector(a.orgId, (c) => errorCode(c.query("update audit_log set outcome = 'ok' where org_id = $1", [a.orgId])))).toBe("42501");
    expect(await asConnector(a.orgId, (c) => errorCode(c.query("delete from audit_log where org_id = $1", [a.orgId])))).toBe("42501");
    // Another company's context sees none of a's rows.
    const seen = await asConnector(b.orgId, async (c) => (await c.query("select count(*)::int as n from audit_log where org_id = $1", [a.orgId])).rows[0]);
    expect(seen).toEqual({ n: 0 });
  });
});

describe("per-user limits on reads", () => {
  it("refuses read-only tools once the read limit is used up, with when to retry", async () => {
    const me = await connect();
    await exhaust(me, "read");
    const answer = await callTool(me.accessToken, "whoami");
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).toMatch(/^Rate limit reached \(429\): each user can make at most 120 look-ups per 60 seconds\. whoami did nothing\. Try again in \d+ seconds?/);
    // Writes have their own allowance: clear_draft still answers.
    const write = await callTool(me.accessToken, "clear_draft");
    expect(write.content[0]?.text).not.toMatch(/Rate limit/);
  });

  it("limits the tools that call Workers AI separately, so searching can't run up the bill", async () => {
    const me = await connect();
    await exhaust(me, "search");
    for (const [tool, args] of [["search_sales_policy", { question: "What discount can a new customer get?" }], ["find_products", { description: "a cold drinks display case" }]] as const) {
      const answer = await callTool(me.accessToken, tool, args);
      expect(answer.content[0]?.text, tool).toMatch(/^Rate limit reached \(429\): each user can make at most 30 searches per 60 seconds/);
    }
    // Other reads still work.
    expect((await callTool(me.accessToken, "whoami")).isError).toBeFalsy();
  });

  it("answers any /mcp request with 429 and Retry-After once the request limit is used up", async () => {
    const me = await connect();
    await exhaust(me, "request");
    const answer = await callWithStatus(me.accessToken, "whoami");
    expect(answer.status).toBe(429);
    expect(JSON.parse(answer.text).error.message).toMatch(/^Rate limit reached \(429\): each user can make at most 300 requests per 60 seconds/);
    // Another user is unaffected: limits are per user.
    const other = await connect();
    expect((await callWithStatus(other.accessToken, "whoami")).status).toBe(200);
  });
});

describe("no secret in logs, errors or tool results", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never logs or returns the token, the server's secrets, a webhook secret or a user's email", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    }
    const me = await connect();
    const results: unknown[] = [];
    // Successes, refusals, validation errors and a confirmation, through the real /mcp path.
    results.push(await callTool(me.accessToken, "whoami"));
    results.push(await callTool(me.accessToken, "list_company_members"));
    results.push(await callTool(me.accessToken, "remove_member", { email: me.email }));
    results.push(await callTool(me.accessToken, "update_company_settings", { currency: "EUR" }));
    results.push(await callTool(me.accessToken, "update_company_settings", { currency: "EUR", confirmation_token: "forged", confirm_text: "UPDATE" }));
    results.push(await callTool(me.accessToken, "create_order", { customer: "x", items: [] }));
    results.push(await callWithStatus("not-a-token", "whoami"));

    const secrets = {
      "the access token": me.accessToken,
      BETTER_AUTH_SECRET: (env as unknown as { BETTER_AUTH_SECRET: string }).BETTER_AUTH_SECRET,
      CONFIRMATION_KEY: (env as unknown as { CONFIRMATION_KEY: string }).CONFIRMATION_KEY,
      "the user's password": me.password,
    };
    const logged = lines.join("\n");
    const returned = JSON.stringify(results);
    for (const [name, value] of Object.entries(secrets)) {
      expect(logged.includes(value), `${name} in the logs`).toBe(false);
      expect(returned.includes(value), `${name} in a result`).toBe(false);
    }
    // Personal data stays out of the logs (results may show a member's email to an admin, by design).
    expect(logged.includes(me.email), "an email in the logs").toBe(false);
    // The tool-call line was written, as JSON, with IDs only (step 17: src/observability/log.ts).
    expect(logged).toContain('"message":"tool call"');
  });

  it("no log call in the source names a token, secret, password, cookie or authorization header", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    for (const [file, source] of Object.entries(sources)) {
      // console.* and, from step 17, the structured logger (log.info, logEvent...).
      for (const call of source.matchAll(/(?:console|log)\.(log|info|warn|error|debug)\(([\s\S]*?)\);|logEvent\(([\s\S]*?)\);/g)) {
        expect(call[2] ?? call[3], `${file}: ${call[0].slice(0, 80)}`).not.toMatch(/\b(token|accessToken|secret|password|cookie|authorization)\b\s*[:,}]/i);
      }
    }
  });
});
