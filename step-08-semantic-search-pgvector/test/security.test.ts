import { afterEach, describe, expect, it, vi } from "vitest";
import { requireSecret } from "../src/auth/auth";
import { workersCimdFetch } from "../src/auth/cimd-fetch";
import { BASE, call, CLAUDE_CALLBACK, cookieFrom, json, newUser, pkcePair, randomTestIp } from "./oauth";

// The fixes from the security review, each pinned by a test so it can't
// quietly come undone.

describe("secret handling", () => {
  it("refuses to run without a real secret", () => {
    // Without this, Better Auth would quietly use its public default secret.
    expect(() => requireSecret({})).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => requireSecret({ BETTER_AUTH_SECRET: "" })).toThrow();
    expect(() => requireSecret({ BETTER_AUTH_SECRET: "too-short" })).toThrow();
    const good = "x".repeat(32);
    expect(requireSecret({ BETTER_AUTH_SECRET: good })).toBe(good);
  });
});

describe("rate limiting", () => {
  it("blocks password guessing from one IP address", async () => {
    const ip = randomTestIp();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await call("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({ email: "nobody@example.com", password: `wrong password ${i}` }),
      });
      statuses.push(response.status);
    }
    // Three tries per 10 seconds, then 429 Too Many Requests.
    expect(statuses.slice(0, 3).every((s) => s === 401)).toBe(true);
    expect(statuses[3]).toBe(429);

    // A different visitor isn't affected.
    const other = await call("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": randomTestIp() },
      body: JSON.stringify({ email: "nobody@example.com", password: "another wrong one" }),
    });
    expect(other.status).toBe(401);
  });
});

describe("open client registration (DCR)", () => {
  async function register(body: Record<string, unknown>) {
    return call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Some app", redirect_uris: [CLAUDE_CALLBACK], ...body }),
    });
  }

  it("registers public clients", async () => {
    const response = await register({ token_endpoint_auth_method: "none" });
    expect(response.status).toBe(201);
    expect((await json(response)).client_secret).toBeUndefined();
  });

  it("refuses confidential clients, and requests that don't say", async () => {
    for (const method of ["client_secret_post", "client_secret_basic", "private_key_jwt", undefined]) {
      const response = await register(method ? { token_endpoint_auth_method: method } : {});
      expect(response.status).toBe(400);
      expect((await json(response)).error).toBe("invalid_client_metadata");
    }
  });

  it("refuses non-HTTPS and script redirect URIs", async () => {
    for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "https://evil.example/cb#fragment"]) {
      const response = await register({ token_endpoint_auth_method: "none", redirect_uris: [uri] });
      expect(response.status).toBe(400);
    }
  });

  it("never sends a code to a redirect URI the client didn't register", async () => {
    const registered = await register({ token_endpoint_auth_method: "none" });
    const { client_id } = await json<{ client_id: string }>(registered);
    const { challenge } = await pkcePair();
    for (const redirect of ["https://evil.example/cb", `${CLAUDE_CALLBACK}/../evil`, `${CLAUDE_CALLBACK}?x=1`]) {
      const query = new URLSearchParams({
        response_type: "code", client_id, redirect_uri: redirect, scope: "openid", state: "s",
        code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp`,
      });
      const response = await call(`/api/auth/oauth2/authorize?${query}`);
      // The error stays on our own server; nothing goes to the unregistered address.
      expect(new URL(response.headers.get("location") ?? "", BASE).origin).toBe(BASE);
    }
  });

  it("labels a self-registered app's name as unverified on the consent page", async () => {
    const registered = await register({ client_name: "Claude", token_endpoint_auth_method: "none" });
    const { client_id } = await json<{ client_id: string }>(registered);
    const { challenge } = await pkcePair();
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: CLAUDE_CALLBACK, scope: "openid", state: "s",
      code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp`,
    });
    const signIn = new URL((await call(`/api/auth/oauth2/authorize?${query}`)).headers.get("location")!, BASE);
    const signUp = await call("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ...newUser(), oauth_query: signIn.search.slice(1) }),
    });
    const consent = new URL((await json<{ url: string }>(signUp)).url, BASE);
    const page = await call(`${consent.pathname}${consent.search}`, { headers: { cookie: cookieFrom(signUp) } });
    const html = await page.text();
    expect(html).toContain("Unverified name");
    expect(page.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });
});

describe("CIMD transport limits", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stops reading a document that grows past the size cap", async () => {
    // No Content-Length, so only the streamed count can catch it.
    const big = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 100; i++) controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(big, { status: 200 }));
    await expect(workersCimdFetch("https://client.example.com/metadata.json")).rejects.toThrow(/too large/);
  });

  it("returns redirects without following them", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: "https://internal.example/" } }),
    );
    const response = await workersCimdFetch("https://client.example.com/metadata.json");
    expect(response.status).toBe(302);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("refuses non-public URLs before fetching anything", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(workersCimdFetch("https://127.0.0.1/metadata.json")).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});
