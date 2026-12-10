import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, claimsOf, connect, MCP_URL } from "./oauth";

// /mcp requires a token, answers without one in the way MCP clients expect,
// and hands every handler the caller: user, company (from the token) and role
// (from D1, on every request).

let nextId = 1;

/** A 2025-era tools/call request (no per-request envelope needed). */
function toolCall(name: string, token?: string): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      Host: "localhost:8787",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: {} } }),
  });
}

type Whoami = { userId: string; orgId: string; role: string; companyName: string };

async function whoami(token: string): Promise<{ status: number; result?: Whoami; text: string }> {
  const response = await exports.default.fetch(toolCall("whoami", token));
  const text = await response.text();
  if (response.status !== 200) return { status: response.status, text };
  const data = text.includes("data: ") ? text.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : text;
  const message = JSON.parse(data) as { result?: { structuredContent?: Whoami } };
  return { status: 200, result: message.result?.structuredContent, text };
}

describe("without a valid token", () => {
  it("answers 401 with a pointer to the protected resource metadata", async () => {
    const response = await exports.default.fetch(toolCall("whoami"));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    // This is what tells Claude and ChatGPT where to start signing the user in.
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("refuses a made-up token", async () => {
    const response = await exports.default.fetch(toolCall("whoami", "not-a-real-token"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("invalid_token");
  });

  it("refuses a token that wasn't issued for /mcp", async () => {
    // Without the resource parameter, the token isn't bound to this server.
    const { accessToken } = await connect({ resource: null });
    const response = await exports.default.fetch(toolCall("whoami", accessToken));
    expect(response.status).toBe(401);
  });

  it("answers a CORS preflight without a token", async () => {
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: "OPTIONS",
        headers: { Host: "localhost:8787", Origin: "http://localhost:8787", "Access-Control-Request-Method": "POST" },
      }),
    );
    expect(response.status).toBeLessThan(300);
  });
});

describe("with a valid token", () => {
  it("gives handlers the user, the company from the token, and the role from D1", async () => {
    const connection = await connect();
    expect(claimsOf(connection.accessToken).org_id).toBe(connection.orgId);

    const { status, result } = await whoami(connection.accessToken);
    expect(status).toBe(200);
    expect(result).toMatchObject({ userId: connection.userId, orgId: connection.orgId, role: "admin", tier: "shared" });
    expect(result?.companyName).toContain("company");
  });

  it("sees a demotion on the very next call, with the same token", async () => {
    const connection = await connect();
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(connection.userId, connection.orgId)
      .run();
    const { result } = await whoami(connection.accessToken);
    expect(result?.role).toBe("member");
  });

  it("refuses a user who was removed from the company, with the same token", async () => {
    const connection = await connect();
    await env.AUTH_DB.prepare("delete from member where userId = ? and organizationId = ?")
      .bind(connection.userId, connection.orgId)
      .run();
    const { status, text } = await whoami(connection.accessToken);
    expect(status).toBe(403);
    expect(text).toContain("no longer a member");
  });

  it("refuses a role this server doesn't know", async () => {
    const connection = await connect();
    await env.AUTH_DB.prepare("update member set role = 'owner' where userId = ? and organizationId = ?")
      .bind(connection.userId, connection.orgId)
      .run();
    const { status } = await whoami(connection.accessToken);
    expect(status).toBe(403);
  });
});
