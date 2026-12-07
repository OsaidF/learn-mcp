import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { isAllowedMetadataUrl } from "../src/auth/cimd-fetch";
import { BASE, CLAUDE_CALLBACK, call, claimsOf as decodeJwt, cookieFrom, json, newUser, pkcePair } from "./oauth";

// These tests drive the Worker the way Claude and ChatGPT do: read discovery,
// register, send the user through sign-in and consent, swap the code for a
// token. They run against a local D1 with the real migration applied.

describe("discovery metadata", () => {
  it("serves protected resource metadata for /mcp (RFC 9728)", async () => {
    const response = await call("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.resource).toBe(`${BASE}/mcp`);
    expect(body.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("advertises CIMD, public clients, PKCE and the DCR fallback (RFC 8414)", async () => {
    const response = await call("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const body = await json<Record<string, unknown> & { token_endpoint_auth_methods_supported: string[]; code_challenge_methods_supported: string[] }>(response);
    expect(body.issuer).toBe(`${BASE}/api/auth`);
    // Claude and ChatGPT choose CIMD only when both of these are present.
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.token_endpoint_auth_methods_supported).toContain("none");
    expect(body.code_challenge_methods_supported).toContain("S256");
    // The fallback for clients without CIMD.
    expect(body.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
  });
});

describe("companies", () => {
  it("creates a personal company on sign-up, with the user as its admin", async () => {
    const user = newUser();
    const response = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(user),
    });
    expect(response.status).toBe(200);
    const { user: created } = await json<{ user: { id: string } }>(response);

    const members = await env.AUTH_DB.prepare("select organizationId, role from member where userId = ?").bind(created.id).all<{ organizationId: string; role: string }>();
    expect(members.results).toHaveLength(1);
    expect(members.results[0]?.role).toBe("admin");

    // The new session starts in that company.
    const session = await env.AUTH_DB.prepare("select activeOrganizationId from session where userId = ?").bind(created.id).first<{ activeOrganizationId: string }>();
    expect(session?.activeOrganizationId).toBe(members.results[0]?.organizationId);
  });
});

describe("the OAuth flow a client runs", () => {
  it("issues a token for /mcp that names the user's company", async () => {
    // 1. Register (the DCR fallback; CIMD would need a real HTTPS document).
    const registration = await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }),
    });
    expect(registration.status).toBeLessThan(300);
    const { client_id } = await json<{ client_id: string }>(registration);

    // 2. Authorize. Signed out, so we're sent to the sign-in page with a signed query.
    const { verifier, challenge } = await pkcePair();
    const authorizeQuery = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: CLAUDE_CALLBACK,
      scope: "openid offline_access",
      state: "abc",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${BASE}/mcp`,
    });
    const authorize = await call(`/api/auth/oauth2/authorize?${authorizeQuery}`);
    expect(authorize.status).toBe(302);
    const signIn = new URL(authorize.headers.get("location")!, BASE);
    expect(signIn.pathname).toBe("/sign-in");
    const signedQuery = signIn.search.slice(1);

    // 3. Create an account from the sign-in page; the flow carries on to consent.
    const user = newUser();
    const signUp = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ...user, oauth_query: signedQuery }),
    });
    expect(signUp.status).toBe(200);
    const cookie = cookieFrom(signUp);
    const afterSignUp = await json<{ url: string }>(signUp);
    const consent = new URL(afterSignUp.url, BASE);
    expect(consent.pathname).toBe("/consent");

    // The consent page renders for the signed-in user.
    const consentPage = await call(`${consent.pathname}${consent.search}`, { headers: { cookie } });
    expect(consentPage.status).toBe(200);
    const html = await consentPage.text();
    expect(html).toContain("Test client");
    expect(html).toContain("claude.ai");

    // 4. Allow. Better Auth sends us back to the client's callback with a code.
    const allow = await call("/api/auth/oauth2/consent", {
      method: "POST",
      // Browsers send Origin; Better Auth refuses cookie-authenticated POSTs
      // without it (CSRF protection).
      headers: { "Content-Type": "application/json", Origin: BASE, cookie },
      body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
    });
    expect(allow.status).toBe(200);
    const callback = new URL((await json<{ url: string }>(allow)).url);
    expect(`${callback.origin}${callback.pathname}`).toBe(CLAUDE_CALLBACK);
    expect(callback.searchParams.get("state")).toBe("abc");
    const code = callback.searchParams.get("code")!;

    // 5. Swap the code for tokens, as the client does (form-encoded, PKCE).
    const token = await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CLAUDE_CALLBACK,
        client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    });
    expect(token.status).toBe(200);
    const tokens = await json<{ access_token: string; refresh_token?: string }>(token);
    expect(tokens.refresh_token).toBeTruthy();

    // The access token is a JWT for /mcp, from our issuer, naming the company.
    const claims = decodeJwt(tokens.access_token);
    expect(claims.iss).toBe(`${BASE}/api/auth`);
    expect([claims.aud].flat()).toContain(`${BASE}/mcp`);
    const company = await env.AUTH_DB.prepare("select m.organizationId from member m join user u on u.id = m.userId where u.email = ?").bind(user.email).first<{ organizationId: string }>();
    expect(claims.org_id).toBe(company?.organizationId);
    expect(claims.sub).toBeTruthy();
  });
});

describe("CIMD metadata URL checks (Workers transport)", () => {
  it.each([
    ["https://chatgpt.com/oauth/client.json", true],
    ["https://claude.ai/oauth/claude-code-client-metadata", true],
    ["http://chatgpt.com/oauth/client.json", false],
    ["https://127.0.0.1/client.json", false],
    ["https://[::1]/client.json", false],
    ["https://localhost/client.json", false],
    ["https://printer.local/client.json", false],
    ["https://intranet/client.json", false],
    ["https://user:pass@example.org/client.json", false],
    ["https://example.org:8443/client.json", false],
  ])("%s → %s", (url, allowed) => {
    expect(isAllowedMetadataUrl(url)).toBe(allowed);
  });
});
