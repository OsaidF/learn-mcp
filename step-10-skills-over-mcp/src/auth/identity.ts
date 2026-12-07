import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import { getAuth, mcpResourceUrl } from "./auth";
import { type Refusal, resolveTenant, toAuthInfo } from "../tenant/context";

/**
 * Guards /mcp. Every request must carry `Authorization: Bearer <token>`.
 *
 * requireMcpAuth (from Better Auth's MCP plugin) checks the token before any
 * MCP code runs: its signature against our published keys, the issuer, the
 * expiry, and that its audience is this server's /mcp URL, so a token minted
 * for another server is refused (RFC 8707). A missing or bad token gets
 *
 *   HTTP 401
 *   WWW-Authenticate: Bearer resource_metadata="<url>/.well-known/oauth-protected-resource/mcp"
 *
 * which is what tells Claude and ChatGPT where to sign the user in.
 *
 * With a valid token, resolveTenant (src/tenant/context.ts) builds the tenant
 * context: the company from the token, and the user's CURRENT membership and
 * role from D1. The token can't be trusted for those: it may have been issued
 * before the user was removed or demoted. No membership, no context: the
 * request is refused before any MCP code runs.
 */
export function protectMcp(
  env: Env,
  serve: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = mcpResourceUrl(env);
  return requireMcpAuth(
    getAuth(env),
    async (request, claims) => {
      const resolved = await resolveTenant(env.AUTH_DB, {
        userId: stringClaim(claims, "sub"),
        orgId: stringClaim(claims, "org_id"),
      });
      if (!resolved.ok) return forbidden(REFUSALS[resolved.refusal]);

      const authInfo = toAuthInfo(resolved.tenant, bearerToken(request), {
        clientId: stringClaim(claims, "azp") ?? stringClaim(claims, "client_id") ?? "unknown",
        scopes: (stringClaim(claims, "scope") ?? "").split(" ").filter(Boolean),
        expiresAt: claims.exp,
        resource: new URL(resource),
      });
      return serve(request, authInfo);
    },
    // Must match mcp({ resource }) in auth.ts: tokens for any other audience fail.
    { resource },
  );
}

const REFUSALS: Record<Refusal, string> = {
  // A token from our issuer for /mcp always names both; refuse anything else.
  no_company_in_token: "This token doesn't name a user and a company. Disconnect and connect again.",
  not_a_member:
    "You are no longer a member of the company this connection was made for. " +
    "Ask an admin to add you again, or disconnect and connect again to choose another company.",
  unknown_role:
    "Your role in this company isn't one this server knows, so it can't tell what you may do. Ask a company admin to set your role to admin or member.",
  company_not_set_up:
    "This company isn't set up on this server yet, so there is nowhere to read its data from. Tell the user to contact the server's operator.",
};

function stringClaim(claims: JWTPayload, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function bearerToken(request: Request): string {
  return request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
}

/**
 * The token is fine, but this user may not use this company's data. 403, not
 * 401: signing in again with the same account wouldn't help. The body is a
 * JSON-RPC error so MCP clients can show the message.
 */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status: 403 });
}
