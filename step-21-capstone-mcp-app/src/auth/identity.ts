import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createInsufficientScopeError } from "better-auth/oauth2";
import type { JWTPayload } from "jose";
import { getAuth, mcpResourceUrl } from "./auth";
import { BASE_SCOPE, MCP_SCOPES, type Scope, scopeForMessage } from "./scopes";
import { type Refusal, resolveTenant, toAuthInfo } from "../tenant/context";
import { CALL_LIMITS } from "../state/user-state";
import { checkCallLimit } from "../tools/rate-limit";

/** Who issues this server's tokens: Better Auth, mounted at /api/auth. */
export const tokenIssuer = (env: Env) => `${env.BETTER_AUTH_URL}/api/auth`;

/**
 * Guards /mcp. Every request must carry `Authorization: Bearer <token>`.
 *
 * 1. requireMcpAuth (Better Auth's MCP plugin) checks the token before any MCP
 *    code runs: its signature against our own published keys, that its
 *    ISSUER is this server's auth server, that it hasn't EXPIRED, that its
 *    AUDIENCE is this server's /mcp URL (RFC 8707: a token minted for another
 *    server is refused), that it names the client it was issued to (azp), and
 *    that it carries inventory:read, which every request needs. Failures answer:
 *
 *      401  no token, or a bad one (wrong signature, issuer or audience,
 *           expired). WWW-Authenticate: Bearer resource_metadata="...", plus
 *           error="invalid_token" when a token was sent, and the scopes to ask
 *           for. This is what tells Claude and ChatGPT to sign the user in.
 *      403  a good token without a scope this request needs:
 *           WWW-Authenticate: Bearer error="insufficient_scope", scope="...",
 *           so the client can ask the user for that permission (step-up).
 *
 * 2. assertTokenClaims checks issuer, audience and expiry AGAIN, in our own
 *    code (two guards, book lesson 18.4): if the library's behaviour or its
 *    options ever change, a wrong token still can't get in.
 *
 * 3. resolveTenant (src/tenant/context.ts) builds the tenant context: the
 *    company from the token, the user's CURRENT membership and role from D1.
 *    No membership, no context: 403 before any MCP code runs.
 *
 * 4. Each JSON-RPC message's scope (src/auth/scopes.ts) is checked: calling
 *    an admin tool needs company:admin, a write tool inventory:write. Missing it
 *    is the 403 insufficient_scope above. Each tool checks again inside.
 *
 * The token itself goes no further than this file: handlers get the verified
 * claims (user, company, scopes), never the token string, so no code can pass
 * a user's token on to another service (MCP forbids token passthrough).
 */
export function protectMcp(
  env: Env,
  serve: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = mcpResourceUrl(env);
  const issuer = tokenIssuer(env);
  return requireMcpAuth(
    getAuth(env),
    async (request, claims) => {
      // 2. Second guard on the token itself.
      const problem = tokenProblem(claims, { issuer, resource, now: Date.now() });
      if (problem) return unauthorized(resource, problem);

      // 3. Who is calling, for which company, with what role right now.
      const resolved = await resolveTenant(env.AUTH_DB, {
        userId: stringClaim(claims, "sub"),
        orgId: stringClaim(claims, "org_id"),
      });
      if (!resolved.ok) return forbidden(REFUSALS[resolved.refusal]);

      // 4. Does this connection have the scope this request needs?
      const scopes = (stringClaim(claims, "scope") ?? "").split(" ").filter(Boolean);
      const needed = await scopesNeeded(request);
      const missing = needed.filter((scope) => !scopes.includes(scope));
      if (missing.length > 0) {
        // Thrown, so requireMcpAuth turns it into the standard 403 challenge.
        throw createInsufficientScopeError(
          missing,
          `This request needs the ${missing.join(" and ")} permission, which this connection was not given. Reconnect and allow it.`,
        );
      }

      // 5. Step 16: the per-user request limit, a backstop for everything that
      //    isn't a tool (resources, skills, tasks, events/poll). Tools have
      //    their own read, search and write limits. Fails open: a hiccup in
      //    the counter must not lock everyone out; the tools' own limits stay.
      const limited = await checkCallLimit("request", "mcp", resolved.tenant, false);
      if (limited && limited !== "unchecked") return tooManyRequests(limited.retryAfterSeconds);

      const authInfo = toAuthInfo(resolved.tenant, {
        clientId: stringClaim(claims, "azp") ?? stringClaim(claims, "client_id") ?? "unknown",
        scopes,
        expiresAt: claims.exp,
        resource: new URL(resource),
      });
      return serve(request, authInfo);
    },
    {
      // Must match mcp({ resource }) in auth.ts: tokens for any other audience fail.
      resource,
      // Named here rather than left to the library's default, so the rule is visible.
      issuer,
      // Every request needs inventory:read; a token without it gets 403 insufficient_scope.
      requiredScopes: [BASE_SCOPE],
      // A 401 tells the client every scope /mcp knows, so Claude and ChatGPT
      // ask for them in one consent instead of stepping up tool by tool. A
      // client may ask for fewer; it then gets a 403 naming the one it lacks.
      challengeScopes: [...MCP_SCOPES],
    },
  );
}

/**
 * What is wrong with a verified token's claims, or null. requireMcpAuth has
 * already checked all of this; this is the second, independent check.
 */
export function tokenProblem(
  claims: JWTPayload,
  expected: { issuer: string; resource: string; now: number },
): string | null {
  if (claims.iss !== expected.issuer) return "The token was issued by another server.";
  const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  if (!audiences.includes(expected.resource)) return "The token was issued for another server.";
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= expected.now) return "The token has expired.";
  return null;
}

/**
 * The scopes the JSON-RPC message(s) in this request need, beyond inventory:read.
 * Reads a copy of the body; the MCP handler reads the original. A body that
 * isn't JSON needs nothing more here: the MCP handler rejects it.
 */
async function scopesNeeded(request: Request): Promise<Scope[]> {
  if (request.method !== "POST") return [];
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return [];
  }
  const messages = Array.isArray(body) ? body : [body];
  return [...new Set(messages.map(scopeForMessage))].filter((scope) => scope !== BASE_SCOPE);
}

const REFUSALS: Record<Refusal, string> = {
  // A token from our issuer for /mcp always names both; refuse anything else.
  no_company_in_token: "This token doesn't name a user and a company. Disconnect and connect again.",
  not_a_member:
    "You are no longer a member of the company this connection was made for. " +
    "Ask the company's owner to add you again, or disconnect and connect again to choose another company.",
  unknown_role:
    "Your role in this company isn't one this server knows, so it can't tell what you may do. Ask the company's owner to set your role to owner, manager or staff.",
  company_not_set_up:
    "This company isn't set up on this server yet, so there is nowhere to read its data from. Tell the user to contact the server's operator.",
};

function stringClaim(claims: JWTPayload, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 401 from our own claim check, shaped like the library's: the client should
 * get a new token. Only reachable if the library let a bad token through.
 */
function unauthorized(resource: string, description: string): Response {
  const metadata = new URL(`/.well-known/oauth-protected-resource${new URL(resource).pathname}`, resource).href;
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32000, message: `Unauthorized (401): ${description} Connect again to get a new one.` } },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="${description}", resource_metadata="${metadata}"`,
      },
    },
  );
}

/** 429 with Retry-After, and a JSON-RPC error body an MCP client can show. Nothing was done. */
function tooManyRequests(retryAfterSeconds: number): Response {
  const { limit, windowMs } = CALL_LIMITS.request;
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32029,
        message: `Rate limit reached (429): each user can make at most ${limit} requests per ${windowMs / 1000} seconds. Nothing was done. Try again in ${retryAfterSeconds} seconds.`,
      },
    },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}

/**
 * The token is fine, but this user may not use this company's data. 403, not
 * 401: signing in again with the same account wouldn't help. The body is a
 * JSON-RPC error so MCP clients can show the message.
 */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: `Forbidden (403): ${message}` } }, { status: 403 });
}
