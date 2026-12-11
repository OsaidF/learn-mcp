import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isLoopbackRedirect } from "../src/auth/pages";
import { isAllowedMetadataUrl, workersCimdFetch } from "../src/auth/cimd-fetch";
import { EVENTS_EXTENSION } from "../src/events/catalog";
import { callbackUrlProblem } from "../src/events/webhook";
import { asOwner, hasDatabase } from "./db";
import { callTool, rpc2026 } from "./mcp";
import { BASE, CLAUDE_CALLBACK, call, connect, cookieFrom, json, newUser, pkcePair } from "./oauth";

// Step 16, prompt 7: the risks in SECURITY.md that had no test of their own
// yet (R3's guessed IDs, R7, R11, R13). Each describe names its risk.

// ------------------------------------------------------------------ R11 SSRF
describe("R11: server-side request forgery through webhook and CIMD URLs", () => {
  afterEach(() => vi.restoreAllMocks());

  // Every way a URL can point at something private or odd. Both checks must refuse each one.
  const refused = [
    ["plain http", "http://hooks.receiver.com/x"],
    ["loopback IPv4", "https://127.0.0.1/x"],
    ["loopback, short form", "https://127.1/x"],
    ["loopback as one decimal number", "https://2130706433/x"],
    ["loopback in hex", "https://0x7f000001/x"],
    ["cloud metadata address", "https://169.254.169.254/latest/meta-data"],
    ["private 10/8", "https://10.0.0.5/x"],
    ["private 192.168/16", "https://192.168.1.10/x"],
    ["IPv6 loopback", "https://[::1]/x"],
    ["IPv4-mapped IPv6", "https://[::ffff:127.0.0.1]/x"],
    ["localhost", "https://localhost/x"],
    ["a .localhost name", "https://api.localhost/x"],
    ["a single-label intranet name", "https://intranet/x"],
    ["a .internal name (cloud metadata DNS)", "https://metadata.google.internal/x"],
    ["a .local name", "https://printer.local/x"],
    ["user and password in the URL", "https://user:pass@hooks.receiver.com/x"],
    ["a non-default port", "https://hooks.receiver.com:8443/x"],
    ["not a URL", "hooks.receiver.com/x"],
    ["javascript:", "javascript:alert(1)"],
    ["file:", "file:///etc/passwd"],
  ] as const;

  for (const [what, url] of refused) {
    it(`refuses ${what}`, () => {
      expect(callbackUrlProblem(url), `webhook: ${url}`).not.toBeNull();
      expect(isAllowedMetadataUrl(url), `CIMD: ${url}`).toBe(false);
    });
  }

  it("accepts a public https host name", () => {
    expect(callbackUrlProblem("https://hooks.receiver.com/mcp-events")).toBeNull();
    expect(isAllowedMetadataUrl("https://client.receiver.com/metadata.json")).toBe(true);
  });

  it("events/subscribe refuses a private callback before sending anything to it", async () => {
    const me = await connect();
    const spy = vi.spyOn(globalThis, "fetch");
    const secret = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
    const answer = await rpc2026(
      me.accessToken,
      "events/subscribe",
      { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://169.254.169.254/latest", secret }, cursor: null },
      { extensions: { [EVENTS_EXTENSION]: {} } },
    );
    expect(answer.error?.message).toMatch(/IP address|public host/);
    expect(spy.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).includes("169.254"))).toEqual([]);
  });

  it("the CIMD fetch refuses every private URL without fetching", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    for (const [, url] of refused) await expect(workersCimdFetch(url), url).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ R7 OAuth clients
describe("R7: OAuth client abuse", () => {
  const register = (body: Record<string, unknown>) =>
    call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test app", redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none", ...body }),
    });

  /** Registers a client, starts authorize, signs a new user up, and returns the consent page's HTML. */
  async function consentFor(client: Record<string, unknown>, redirect: string): Promise<string> {
    const registered = await register({ ...client, redirect_uris: [redirect] });
    expect(registered.status, await registered.clone().text()).toBeLessThan(300);
    const { client_id } = await json<{ client_id: string }>(registered);
    const { challenge } = await pkcePair();
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: redirect, scope: "openid", state: "s",
      code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp`,
    });
    const signIn = new URL((await call(`/api/auth/oauth2/authorize?${query}`)).headers.get("location")!, BASE);
    const signUp = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ...newUser(), oauth_query: signIn.search.slice(1) }),
    });
    const consent = new URL((await json<{ url: string }>(signUp)).url, BASE);
    return (await call(`${consent.pathname}${consent.search}`, { headers: { cookie: cookieFrom(signUp) } })).text();
  }

  it("tells loopback redirects apart from real ones", () => {
    for (const uri of ["http://localhost:3334/callback", "http://127.0.0.1:8080/cb", "http://[::1]:9000/cb", "http://app.localhost/cb"]) {
      expect(isLoopbackRedirect(uri), uri).toBe(true);
    }
    for (const uri of [CLAUDE_CALLBACK, "https://chatgpt.com/connector_platform_oauth_redirect", "not a url", "https://localhost.evil.com/cb"]) {
      expect(isLoopbackRedirect(uri), uri).toBe(false);
    }
  });

  it("warns on the consent page when the app sends the user back to their own computer", async () => {
    // A web client can't register a plain-http loopback redirect...
    const web = await register({ redirect_uris: ["http://127.0.0.1:33418/callback"] });
    expect(web.status).toBe(400);
    // ...but a native app may (RFC 8252), and then any program on the machine could pose as it.
    const html = await consentFor({ client_name: "Claude", application_type: "native" }, "http://127.0.0.1:33418/callback");
    expect(html).toContain("Check this one:");
    expect(html).toContain("Any program on this computer could call itself Claude");
  });

  it("shows no loopback warning for a normal https redirect, and escapes the app's own name", async () => {
    const html = await consentFor({ client_name: `<img src=x onerror=alert(1)>Claude` }, CLAUDE_CALLBACK);
    expect(html).not.toContain("Check this one:");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;Claude");
    expect(html).toContain("Unverified name");
  });

  it("requires PKCE: an authorize request without a code challenge gets no code", async () => {
    const { client_id } = await json<{ client_id: string }>(await register({}));
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: CLAUDE_CALLBACK, scope: "openid", state: "s", resource: `${BASE}/mcp`,
    });
    const response = await call(`/api/auth/oauth2/authorize?${query}`);
    const location = response.headers.get("location") ?? "";
    expect(location).not.toMatch(/[?&]code=/);
    // Refused at once: never sent on to sign-in, where a code could be issued.
    expect(response.status >= 400 || /[?&]error=/.test(location), `${response.status} ${location}`).toBe(true);
  });
});

// ------------------------------------------------------------------ R3 guessed IDs
describe.skipIf(!hasDatabase)("R3: another company's IDs, guessed or leaked", () => {
  it("can't read another company's import by its ID, or accept an invitation sent to someone else", async () => {
    const [victim, attacker] = await Promise.all([connect(), connect()]);
    const importId = crypto.randomUUID();
    await asOwner([
      {
        text: `insert into imports (org_id, import_id, created_by, file_name, rows_total, orders_total, batches_total)
               values ($1, $2::uuid, $3, 'victim-orders.csv', 1, 1, 1)`,
        params: [victim.orgId, importId, victim.userId],
      },
    ]);
    const status = await callTool(attacker.accessToken, "get_import_status", { import_id: importId });
    expect(JSON.stringify(status)).not.toContain("victim-orders.csv");
    expect(status.structuredContent?.imports ?? []).toEqual([]);

    // The victim invites someone; the attacker gets the link (it leaked) and tries to use it.
    const invited = await callTool(victim.accessToken, "invite_member", { email: `invitee-${crypto.randomUUID()}@example.com` });
    const invitationId = new URL(String(invited.structuredContent?.invitation_link)).searchParams.get("id")!;
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: attacker.email, password: attacker.password }),
    });
    const accepted = await call("/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE, cookie: cookieFrom(signIn) },
      body: JSON.stringify({ invitationId }),
    });
    expect(accepted.status).toBeGreaterThanOrEqual(400);
    const joined = await env.AUTH_DB.prepare("select 1 as x from member where userId = ? and organizationId = ?").bind(attacker.userId, victim.orgId).first();
    expect(joined).toBeNull();
    await asOwner([{ text: "delete from imports where org_id = $1", params: [victim.orgId] }]);
  });
});

// ------------------------------------------------------------------ R13 self-approval
describe.skipIf(!hasDatabase)("R13: approving your own report", () => {
  it("asks to type PUBLISH, and says plainly when nobody else has checked the report", async () => {
    const admin = await connect();
    const [own, others] = [crypto.randomUUID(), crypto.randomUUID()];
    await asOwner([
      {
        text: `insert into sales_reports (org_id, report_id, created_by, year, period_start, period_end, status, report)
               values ($1, $2::uuid, $3, 2021, '2021-01-01', '2022-01-01', 'awaiting_approval', '{}'::jsonb), ($1, $4::uuid, 'someone-else', 2022, '2022-01-01', '2023-01-01', 'awaiting_approval', '{}'::jsonb)`,
        params: [admin.orgId, own, admin.userId, others],
      },
    ]);
    type Asked = { resultType?: string; inputRequests?: Record<string, { params: { message: string } }> };
    const ask = async (reportId: string) =>
      (await rpc2026<Asked>(admin.accessToken, "tools/call", { name: "approve_report", arguments: { report_id: reportId } }, { elicitation: { form: {} } })).result!;

    const mine = await ask(own);
    expect(mine.resultType).toBe("input_required");
    expect(mine.inputRequests?.confirm?.params.message).toContain("type PUBLISH");
    expect(mine.inputRequests?.confirm?.params.message).toContain("no second person has checked it");
    const theirs = await ask(others);
    expect(theirs.inputRequests?.confirm?.params.message).not.toContain("no second person");
    await asOwner([{ text: "delete from sales_reports where org_id = $1", params: [admin.orgId] }]);
  });
});
