import { env, exports } from "cloudflare:workers";
import { companyUsage } from "../src/billing/company-usage-stub";
import type { PlanId, PlanSnapshot } from "../src/billing/plans";
import { decodeJwt } from "jose";

// Test helpers that act like an MCP client (Claude or ChatGPT) plus the person
// signing in, against the Worker and a local D1.

export const BASE = "http://localhost:8787";
export const MCP_URL = `${BASE}/mcp`;
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

/**
 * What Claude and ChatGPT ask for: the identity scopes plus every /mcp scope
 * named in the 401 challenge (src/auth/scopes.ts). Tests that need a token with
 * fewer pass their own scope.
 */
export const ALL_SCOPES = "openid offline_access inventory:read inventory:write company:admin";

/**
 * A request to the Worker. Cloudflare adds cf-connecting-ip (the visitor's IP)
 * to every real request, and the auth rate limits count per IP. Each call here
 * gets a random documentation-only IPv6 address (2001:db8::/32) unless the
 * caller sets one, so unrelated tests don't share a rate-limit bucket.
 */
export function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", randomTestIp());
  return exports.default.fetch(new Request(`${BASE}${path}`, { redirect: "manual", ...init, headers }));
}

export function randomTestIp(): string {
  const [a, b] = crypto.getRandomValues(new Uint16Array(2));
  // Vary the network part: rate limits group IPv6 addresses by their /64.
  return `2001:db8:${a!.toString(16)}:${b!.toString(16)}::1`;
}

export async function json<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** The cookies from a response, ready to send back. */
export function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

let userCount = 0;
export function newUser() {
  userCount += 1;
  return {
    name: `Test User ${userCount}`,
    email: `user${userCount}-${crypto.randomUUID()}@example.com`,
    password: "correct horse battery",
  };
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkcePair() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

export async function registerClient(): Promise<string> {
  const response = await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }),
  });
  if (response.status >= 300) throw new Error(`register failed: ${response.status} ${await response.text()}`);
  return (await json<{ client_id: string }>(response)).client_id;
}

/**
 * Puts a test company on a plan, straight into its CompanyUsage object (as the
 * Stripe webhook would after a payment), without Stripe or Neon. Version 0: any
 * real Stripe event in a test replaces it.
 */
export async function setTestPlan(orgId: string, plan: PlanId, status: PlanSnapshot["status"] = "active", version = 0): Promise<void> {
  await companyUsage({ orgId }).setPlan({ plan, status, currentPeriodEnd: null }, version);
}

export type Connection = { accessToken: string; userId: string; orgId: string; email: string; password: string };

/**
 * The whole connect flow for a brand-new user: register the client, start
 * authorize, create the account on the sign-in page, allow on the consent page,
 * swap the code for a token. Pass `resource: null` to leave out the RFC 8707
 * resource, as a client that doesn't know about /mcp would.
 *
 * Step 20: the new company is put on the Team plan, so suites that test
 * something else (imports, reports, many calls) aren't stopped by Free's
 * limits. Pass plan: "free" or "pro" to test those plans, or plan: null to
 * leave the company with no plan copy at all, as a brand-new company has.
 */
export async function connect(options: { resource?: string | null; scope?: string; plan?: PlanId | null } = {}): Promise<Connection> {
  const resource = options.resource === undefined ? MCP_URL : options.resource;
  const clientId = await registerClient();
  const { verifier, challenge } = await pkcePair();

  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    scope: options.scope ?? ALL_SCOPES,
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(resource ? { resource } : {}),
  });
  const authorize = await call(`/api/auth/oauth2/authorize?${authorizeQuery}`);
  const signIn = new URL(authorize.headers.get("location") ?? "", BASE);

  const user = newUser();
  const signUp = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...user, oauth_query: signIn.search.slice(1) }),
  });
  if (signUp.status !== 200) throw new Error(`sign-up failed: ${signUp.status} ${await signUp.text()}`);
  const cookie = cookieFrom(signUp);
  const consent = new URL((await json<{ url: string }>(signUp)).url, BASE);

  const allow = await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, cookie },
    body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
  });
  if (allow.status !== 200) throw new Error(`consent failed: ${allow.status} ${await allow.text()}`);
  const code = new URL((await json<{ url: string }>(allow)).url).searchParams.get("code") ?? "";

  const token = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      client_id: clientId,
      code_verifier: verifier,
      ...(resource ? { resource } : {}),
    }),
  });
  if (token.status !== 200) throw new Error(`token failed: ${token.status} ${await token.text()}`);
  const { access_token } = await json<{ access_token: string }>(token);

  const row = await env.AUTH_DB.prepare(
    "select u.id as userId, m.organizationId as orgId from user u join member m on m.userId = u.id where u.email = ?",
  )
    .bind(user.email)
    .first<{ userId: string; orgId: string }>();
  if (!row) throw new Error("connected user has no company");
  const plan = options.plan === undefined ? "team" : options.plan;
  if (plan) await setTestPlan(row.orgId, plan);
  return { accessToken: access_token, userId: row.userId, orgId: row.orgId, email: user.email, password: user.password };
}

/**
 * The connect flow for an EXISTING user, for the company they choose: sign in,
 * pick the company on /select-company (shown because they belong to more than
 * one), allow, and swap the code for a token. The token speaks for that company
 * only, exactly as when a person picks it in the browser.
 */
export async function connectTo(
  user: { email: string; password: string },
  orgId: string,
  options: { scope?: string } = {},
): Promise<Connection> {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkcePair();
  const authorize = await call(
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      scope: options.scope ?? ALL_SCOPES,
      state: "test",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP_URL,
    })}`,
  );
  const signIn = new URL(authorize.headers.get("location") ?? "", BASE);

  const signedIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ email: user.email, password: user.password, oauth_query: signIn.search.slice(1) }),
  });
  if (signedIn.status !== 200) throw new Error(`sign-in failed: ${signedIn.status} ${await signedIn.text()}`);
  let cookie = cookieFrom(signedIn);
  let next = new URL((await json<{ url: string }>(signedIn)).url, BASE);

  if (next.pathname === "/select-company") {
    const oauthQuery = next.search.slice(1);
    const active = await call("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE, cookie },
      body: JSON.stringify({ organizationId: orgId, oauth_query: oauthQuery }),
    });
    if (active.status !== 200) throw new Error(`set-active failed: ${active.status} ${await active.text()}`);
    cookie = cookieFrom(active) || cookie;
    const resumed = await call("/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE, cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
    });
    if (resumed.status !== 200) throw new Error(`continue failed: ${resumed.status} ${await resumed.text()}`);
    next = new URL((await json<{ url: string }>(resumed)).url, BASE);
  }

  const allow = await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, cookie },
    body: JSON.stringify({ accept: true, oauth_query: next.search.slice(1) }),
  });
  if (allow.status !== 200) throw new Error(`consent failed: ${allow.status} ${await allow.text()}`);
  const code = new URL((await json<{ url: string }>(allow)).url).searchParams.get("code") ?? "";

  const token = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      client_id: clientId,
      code_verifier: verifier,
      resource: MCP_URL,
    }),
  });
  if (token.status !== 200) throw new Error(`token failed: ${token.status} ${await token.text()}`);
  const { access_token } = await json<{ access_token: string }>(token);
  const claims = decodeJwt(access_token);
  return { accessToken: access_token, userId: String(claims.sub), orgId: String(claims.org_id), email: user.email, password: user.password };
}

/** The claims inside a token, without verifying it (for assertions only). */
export const claimsOf = decodeJwt;
