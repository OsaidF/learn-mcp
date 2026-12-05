import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import { getAuth, mcpResourceUrl } from "./auth";
import { Caller, toAuthInfo } from "./caller";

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
 * With a valid token, we then ask D1 for the user's CURRENT membership in the
 * company named in the token. The token can't be trusted for that: it may have
 * been issued before the user was removed or demoted.
 */
export function protectMcp(
  env: Env,
  serve: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = mcpResourceUrl(env);
  return requireMcpAuth(
    getAuth(env),
    async (request, claims) => {
      const userId = stringClaim(claims, "sub");
      const orgId = stringClaim(claims, "org_id");
      if (!userId || !orgId) {
        // A token from our issuer for /mcp always has both; refuse anything else.
        return forbidden("This token doesn't name a user and a company. Disconnect and connect again.");
      }

      const role = await currentRole(env.AUTH_DB, userId, orgId);
      if (!role) {
        return forbidden(
          "You are no longer a member of the company this connection was made for. " +
            "Ask an admin to add you again, or disconnect and connect again to choose another company.",
        );
      }

      const caller: Caller = { userId, orgId, role };
      const authInfo = toAuthInfo(caller, bearerToken(request), {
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

/** The user's role in that company right now, or null if they aren't a member. */
async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Caller["role"] | null> {
  const row = await db
    .prepare("select role from member where userId = ? and organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  // Only the two roles this server knows. Anything else (say, a future role
  // added in the database) gets no access until the code knows what it may do.
  const parsed = Caller.shape.role.safeParse(row?.role);
  return parsed.success ? parsed.data : null;
}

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
