/// <reference types="vite/client" />
// (for import.meta.glob, used by the no-passthrough checks at the end)
import { env, exports } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { tokenIssuer, tokenProblem } from "../src/auth/identity";
import { MCP_SCOPES, scopeForMessage, TOOL_SCOPES } from "../src/auth/scopes";
import { guardToolScopes } from "../src/auth/tool-scope-guard";
import { TOKEN_WITHHELD } from "../src/tenant/context";
import { rpcWithStatus } from "./mcp";
import { BASE, claimsOf, connect, MCP_URL } from "./oauth";

// Step 16, risks R2 and R6 in SECURITY.md: every /mcp request's token is
// checked for issuer, audience and expiry; each tool needs its own scope; a
// missing scope is a 403 the client can act on; no user token leaves /mcp.

const ISSUER = `${BASE}/api/auth`;
const RESOURCE_METADATA = `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`;

let nextId = 1;

/** A raw /mcp request, so tests can see the HTTP status and headers. */
async function post(token: string | null, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
}

const callTool = (token: string, name: string, args: Record<string, unknown> = {}) => post(token, "tools/call", { name, arguments: args });

/**
 * A token signed with THIS server's real signing key, with claims of our
 * choosing: only the claim under test is wrong, so a refusal can only be
 * because of that claim.
 */
async function forge(claims: Record<string, unknown>): Promise<string> {
  const { token } = await getAuth(env).api.signJWT({ body: { payload: claims } });
  return token;
}

/** The claims of a real, working token, as a starting point for forged ones. */
async function realClaims(): Promise<Record<string, unknown>> {
  const { accessToken } = await connect();
  return { ...claimsOf(accessToken) };
}

describe("401: no token, or a token that isn't for this server", () => {
  it("answers no token with a challenge naming the metadata and every /mcp scope", async () => {
    const response = await post(null, "tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(RESOURCE_METADATA);
    expect(challenge).toContain(`scope="${MCP_SCOPES.join(" ")}"`);
  });

  it("issues tokens from our issuer, for /mcp and our own auth server only, with an expiry", async () => {
    const claims = await realClaims();
    expect(claims.iss).toBe(ISSUER);
    expect(tokenIssuer(env)).toBe(ISSUER);
    // /mcp, plus (because the client asked for openid) our own userinfo
    // endpoint. Never a third party's server.
    const audiences = [claims.aud].flat() as string[];
    expect(audiences).toContain(MCP_URL);
    for (const audience of audiences) expect(audience === MCP_URL || audience.startsWith(`${ISSUER}/`), audience).toBe(true);
    expect(typeof claims.exp).toBe("number");
  });

  // Each forged token is signed with our own key: the signature is valid, so
  // the ONLY reason to refuse it is the claim named in the test.
  it("accepts a forged copy of a real token (so the refusals below are about the claim)", async () => {
    const response = await callTool(await forge(await realClaims()), "whoami");
    expect(response.status).toBe(200);
  });

  it.each([
    ["for another server (audience)", { aud: "https://other-server.example.com/mcp" }],
    ["for this server's auth API instead of /mcp (audience)", { aud: `${BASE}/api/auth` }],
    ["from another issuer", { iss: "https://evil.example.com/api/auth" }],
    ["that expired a minute ago", { exp: Math.floor(Date.now() / 1000) - 60 }],
    ["with no audience", { aud: undefined }],
    ["with no client (azp)", { azp: undefined }],
  ])("refuses a token %s", async (_label, change) => {
    const token = await forge({ ...(await realClaims()), ...change });
    const response = await callTool(token, "whoami");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain(RESOURCE_METADATA);
  });

  it("refuses a token signed with someone else's key, even with all the right claims", async () => {
    const { privateKey } = await generateKeyPair("EdDSA");
    const claims = await realClaims();
    const token = await new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", kid: "attacker" }).sign(privateKey);
    const response = await callTool(token, "whoami");
    expect(response.status).toBe(401);
  });

  it("checks issuer, audience and expiry a second time in our own code", () => {
    const expected = { issuer: ISSUER, resource: MCP_URL, now: Date.now() };
    const good = { iss: ISSUER, aud: MCP_URL, exp: Math.floor(Date.now() / 1000) + 60 };
    expect(tokenProblem(good, expected)).toBeNull();
    expect(tokenProblem({ ...good, iss: "https://evil.example.com/api/auth" }, expected)).toMatch(/another server/);
    expect(tokenProblem({ ...good, aud: ["https://other.example.com/mcp"] }, expected)).toMatch(/another server/);
    expect(tokenProblem({ ...good, exp: Math.floor(Date.now() / 1000) - 1 }, expected)).toMatch(/expired/);
    expect(tokenProblem({ iss: ISSUER, aud: MCP_URL }, expected)).toMatch(/expired/);
  });
});

describe("403: a good token without the scope a request needs", () => {
  it("refuses a token with no /mcp scope at all, naming sales:read", async () => {
    const { accessToken } = await connect({ scope: "openid offline_access" });
    const response = await post(accessToken, "tools/list");
    expect(response.status).toBe(403);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="sales:read"');
  });

  it("lets a read-only connection read, but not write or administer", async () => {
    const readOnly = await connect({ scope: "openid sales:read" });
    expect(claimsOf(readOnly.accessToken).scope).toBe("openid sales:read");

    // Reading works (the user is their company's admin, so only the scope stops the rest).
    expect((await callTool(readOnly.accessToken, "whoami")).status).toBe(200);
    expect((await post(readOnly.accessToken, "tools/list")).status).toBe(200);

    // A member's write: 403 naming sales:write.
    const write = await callTool(readOnly.accessToken, "clear_draft");
    expect(write.status).toBe(403);
    expect(write.headers.get("WWW-Authenticate")).toContain('scope="sales:write"');
    const body = (await write.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/sales:write/);

    // An admin tool: 403 naming company:admin, even for an admin user.
    const admin = await callTool(readOnly.accessToken, "invite_member", { email: "someone@example.com" });
    expect(admin.status).toBe(403);
    expect(admin.headers.get("WWW-Authenticate")).toContain('scope="company:admin"');

    // A task method that changes a report: 403 naming sales:write.
    const cancel = await post(readOnly.accessToken, "tasks/cancel", { taskId: crypto.randomUUID() });
    expect(cancel.status).toBe(403);
    expect(cancel.headers.get("WWW-Authenticate")).toContain('scope="sales:write"');
  });

  it("keeps write and admin apart: sales:write doesn't open admin tools", async () => {
    const writer = await connect({ scope: "openid sales:read sales:write" });
    expect((await callTool(writer.accessToken, "clear_draft")).status).toBe(200);
    const admin = await callTool(writer.accessToken, "list_company_members");
    expect(admin.status).toBe(403);
    expect(admin.headers.get("WWW-Authenticate")).toContain('scope="company:admin"');
  });

  it("asks for the most powerful scope for a tool it doesn't know", async () => {
    const writer = await connect({ scope: "openid sales:read sales:write" });
    const response = await callTool(writer.accessToken, "delete_everything");
    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate")).toContain('scope="company:admin"');
  });

  it("still checks the role: company:admin doesn't make a member an admin", async () => {
    const connection = await connect();
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(connection.userId, connection.orgId)
      .run();
    const { status, text } = await rpcWithStatus(connection.accessToken, "tools/call", { name: "list_company_members", arguments: {} });
    expect(status).toBe(200);
    expect(text).toMatch(/only company admins/);
  });
});

describe("scope table", () => {
  it("gives every registered tool a scope, and lists no tool that doesn't exist", async () => {
    const { accessToken } = await connect();
    const { result } = await rpcWithStatus<{ tools: { name: string }[] }>(accessToken, "tools/list", {});
    const registered = (result?.tools ?? []).map((t) => t.name).sort();
    expect(registered.length).toBeGreaterThan(0);
    expect(Object.keys(TOOL_SCOPES).sort()).toEqual(registered);
  });

  it("gives every admin-only tool company:admin", () => {
    for (const tool of ["list_company_members", "invite_member", "remove_member", "update_company_settings", "update_company_playbook", "add_policy_document", "bulk_import_orders", "approve_report"]) {
      expect(TOOL_SCOPES[tool as keyof typeof TOOL_SCOPES], tool).toBe("company:admin");
    }
  });

  it("maps messages to scopes", () => {
    expect(scopeForMessage({ method: "tools/list" })).toBe("sales:read");
    expect(scopeForMessage({ method: "resources/read", params: { uri: "ui://x" } })).toBe("sales:read");
    expect(scopeForMessage({ method: "tools/call", params: { name: "create_order" } })).toBe("sales:write");
    expect(scopeForMessage({ method: "tools/call", params: { name: "remove_member" } })).toBe("company:admin");
    expect(scopeForMessage({ method: "tools/call", params: { name: "__proto__" } })).toBe("company:admin");
    expect(scopeForMessage({ method: "tasks/update" })).toBe("sales:write");
    expect(scopeForMessage("not a message")).toBe("sales:read");
  });

  it("refuses inside the tool too, if a call ever gets past /mcp without the scope (second guard)", async () => {
    const server = new McpServer({ name: "test", version: "0" });
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    (server as unknown as { registerTool: unknown }).registerTool = (name: string, _config: unknown, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(name, handler);
    };
    guardToolScopes(server);
    let ran = false;
    server.registerTool("remove_member", { description: "test" }, async () => {
      ran = true;
      return { content: [] };
    });

    const ctxWith = (scopes: string[]) => ({ http: { authInfo: { token: TOKEN_WITHHELD, clientId: "c", scopes } } });
    const refused = (await handlers.get("remove_member")!({}, ctxWith(["sales:read", "sales:write"]))) as { isError?: boolean; content: { text: string }[] };
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/company:admin/);
    expect(ran).toBe(false);

    await handlers.get("remove_member")!({}, ctxWith(["sales:read", "company:admin"]));
    expect(ran).toBe(true);
  });

  it("won't register a tool that has no scope", () => {
    const server = new McpServer({ name: "test", version: "0" });
    guardToolScopes(server);
    expect(() => server.registerTool("brand_new_tool", { description: "test" }, async () => ({ content: [] }))).toThrow(/no scope/);
  });
});

describe("no token passthrough", () => {
  // Every source file, as text (Vite's ?raw import), to check by reading the code.
  const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("found the server's source files", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
  });

  it("reads the Authorization header nowhere in the server", () => {
    // requireMcpAuth (in the library) reads it; our own code never does.
    const readers = Object.entries(sources)
      .filter(([, text]) => /headers\.get\(\s*["'`]authorization["'`]\s*\)/i.test(text))
      .map(([file]) => file);
    expect(readers).toEqual([]);
  });

  it("never reads the token from authInfo, and hands handlers a placeholder instead", () => {
    const readers = Object.entries(sources)
      .filter(([, text]) => /authInfo\??\.token\b/.test(text))
      .map(([file]) => file);
    expect(readers).toEqual([]);
    expect(TOKEN_WITHHELD).not.toMatch(/^ey/);
  });

  it("sends no Authorization or Cookie header on any outbound request", () => {
    // The server's own outbound calls: webhooks, CIMD documents and (scripts
    // only) the Workers AI REST API, which uses the operator's API token, never a user's.
    const offenders = Object.entries(sources)
      .filter(([file]) => !file.endsWith("/embeddings/embeddings.ts"))
      .filter(([, text]) => /fetch\(/.test(text) && /["'`](authorization|cookie)["'`]\s*:/i.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});
