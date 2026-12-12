import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";

// Better Auth's own permissions (who may manage the organization through
// Better Auth's API): the owner gets its owner rights, managers and staff its
// member rights. What each role may do in THIS server is decided per tool
// with hasRole (src/tenant/context.ts).
const ac = createAccessControl(defaultStatements);
const ROLES = {
  owner: ac.newRole(ownerAc.statements),
  manager: ac.newRole(memberAc.statements),
  staff: ac.newRole(memberAc.statements),
};
import { workersCimdFetch } from "./cimd-fetch";
import { MCP_SCOPES } from "./scopes";

// Better Auth is this Worker's OAuth authorization server. Claude and ChatGPT
// send the user here to sign in, then receive an access token for /mcp.
//
// The plugins below must match auth.schema.ts, which the CLI uses to write the
// D1 schema. Change one, change the other, and add a migration.

/** Where the MCP endpoint lives. Tokens are issued for this exact URL. */
export const mcpResourceUrl = (env: Env) => `${env.BETTER_AUTH_URL}/mcp`;

/**
 * The organization plugin's options. Shared with the company tools
 * (src/tools/members.ts), which use the plugin's own data layer
 * (getOrgAdapter) with these same options.
 */
export const ORGANIZATION_OPTIONS = {
  // Stockroom Inventory's three roles (src/tenant/context.ts), read from D1
  // on every request.
  ac,
  roles: ROLES,
  // The person whose sign-up creates a company is its owner. Everyone else
  // joins by invitation, as staff or manager.
  creatorRole: "owner",
  // Users can't create more companies through the API; the server creates
  // each user's personal company. Joining another company needs an invite.
  allowUserToCreateOrganization: false,
  // An invitation link works for 7 days, then the owner sends a new one.
  invitationExpiresIn: 7 * 24 * 60 * 60,
} as const;

/**
 * The scopes this server knows: the identity scopes (for the auth server
 * itself) and the /mcp scopes that decide which tools a connection may use
 * (src/auth/scopes.ts). A client asks for the ones it needs; Claude and
 * ChatGPT ask for all of them, as the 401 challenge from /mcp suggests.
 */
const SCOPES = ["openid", "profile", "email", "offline_access", ...MCP_SCOPES];

/**
 * Builds the auth instance for one request. Nothing is cached in module scope:
 * the env (secrets, the D1 binding) belongs to the request, and Workers may run
 * many copies of this code at once. Building the object is cheap; the state
 * that matters (users, clients, keys) lives in D1.
 */
export function getAuth(env: Env) {
  const auth = betterAuth({
    // The public URL of this Worker, without a trailing slash. Better Auth
    // builds every link and the token issuer from it (issuer: <url>/api/auth).
    baseURL: env.BETTER_AUTH_URL,
    // Signs cookies and the signed authorization request passed between pages,
    // and encrypts the token-signing keys stored in D1. A long random string
    // kept in .dev.vars locally and as a Wrangler secret. requireSecret refuses
    // to start without one (see below).
    secret: requireSecret(env),
    // D1 is SQLite. Better Auth recognises a D1 binding and uses its built-in
    // D1 dialect, so no extra adapter package is needed.
    database: env.AUTH_DB,
    // People sign in with an email address and password (no email service or
    // third-party account needed). 12+ characters, because there is no second
    // factor yet.
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    // The JWT plugin adds its own /token route for session JWTs. MCP clients
    // must use /oauth2/token instead, so the plugin's route is switched off.
    disabledPaths: ["/token"],
    // Don't send usage data from a student's Worker to a third party.
    telemetry: { enabled: false },

    // Slow down password guessing and registration spam. Better Auth only
    // turns this on when NODE_ENV is "production", which Workers don't set, so
    // it is switched on here. The counters live in D1 (migration 0002): the
    // default in-memory counters belong to one copy of the Worker and reset
    // whenever it restarts. Better Auth's built-in rules already allow sign-in
    // and sign-up only 3 times per 10 seconds per IP address.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        // Open registration (the DCR fallback): a client registers once.
        "/oauth2/register": { window: 60, max: 10 },
      },
    },
    advanced: {
      // Cloudflare puts the visitor's real IP address in cf-connecting-ip, and
      // a visitor can't fake it. The default (x-forwarded-for) can be faked,
      // which would let someone dodge the rate limit.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    hooks: {
      // Open registration hands out public clients only (no client secret,
      // PKCE required), which is what MCP clients such as Claude register as.
      // Without this, anyone could also register confidential clients with
      // secrets, which this server never needs.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/oauth2/register") return;
        const method = (ctx.body as { token_endpoint_auth_method?: unknown } | undefined)?.token_endpoint_auth_method;
        if (method !== "none") {
          throw new APIError("BAD_REQUEST", {
            error: "invalid_client_metadata",
            error_description: 'Only public clients can register here: set token_endpoint_auth_method to "none".',
          });
        }
      }),
    },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On first sign-up we create a
          // personal company and make the user its owner. This runs on the
          // server, so we pass the user's ID instead of a signed-in session.
          after: async (user) => {
            const company = await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
            // Better Auth runs this hook after the sign-up's session is saved,
            // so that first session has no company yet. Give it this one.
            if (company) {
              await env.AUTH_DB.batch([
                env.AUTH_DB.prepare("update session set activeOrganizationId = ? where userId = ? and activeOrganizationId is null").bind(
                  company.id,
                  user.id,
                ),
                // Every new company starts on the shared tier. Without a
                // tenants row, /mcp refuses the company rather than guessing
                // where its data lives (src/tenant/context.ts).
                env.AUTH_DB.prepare("insert into tenants (org_id, tier) values (?, 'shared')").bind(company.id),
              ]);
            }
          },
        },
      },
      session: {
        create: {
          // A new session starts in the user's first company, so there is
          // always an active company to put in the token.
          before: async (session) => {
            if (session.activeOrganizationId) return;
            const [first] = await listMemberships(env.AUTH_DB, session.userId);
            if (!first) return;
            return { data: { ...session, activeOrganizationId: first.organizationId } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs (RFC 9068) and publishes the public keys at
      // /api/auth/jwks, so /mcp can verify a token without a database call.
      // disableSettingJwtHeader stops it adding a session JWT header to every
      // response, which MCP clients don't need.
      jwt({ disableSettingJwtHeader: true }),

      // The OAuth 2.1 authorization server, configured for MCP.
      mcp({
        // The MCP endpoint (RFC 8707 resource). Every token's audience is this
        // URL, and /mcp rejects tokens minted for anything else. It is also the
        // `resource` in /.well-known/oauth-protected-resource.
        resource: mcpResourceUrl(env),
        // Pages this Worker serves (src/auth/pages.ts). /oauth2/authorize sends
        // a signed-out user to loginPage, then a signed-in user to consentPage.
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: SCOPES,

        // After sign-in and before consent: which company is this connection
        // for? A user in one company skips the page; a user in several picks one.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ session, isContinuation }) => {
            const memberships = await listMemberships(env.AUTH_DB, session.userId);
            const active = session.activeOrganizationId as string | null | undefined;
            const activeIsValid = memberships.some((m) => m.organizationId === active);
            if (!activeIsValid) return true;
            // Coming back from the page: the choice was saved as the active company.
            if (isContinuation) return false;
            return memberships.length > 1;
          },
          // The consent (and so every token from it) is tied to the chosen
          // company. Better Auth stores it as the token's referenceId.
          consentReferenceId: ({ session }) => {
            const active = session.activeOrganizationId as string | null | undefined;
            if (!active) throw new Error("Choose a company before connecting.");
            return active;
          },
        },
        // Put that company in the access token as org_id. The token says which
        // company; the role is NOT in the token: /mcp looks it up in D1 on
        // every request, so a removal or demotion takes effect immediately.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),

        // Fallback for clients without CIMD: Dynamic Client Registration. The
        // 2026-07-28 spec deprecates it but still allows it. Registration has
        // to be open (no account needed), because the client registers before
        // anyone signs in. Such clients are public (no secret, PKCE required)
        // and may be given any of the scopes above, but only those the user
        // allows on the consent page.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: SCOPES,
        clientRegistrationAllowedScopes: SCOPES,
      }),

      // Client ID Metadata Documents, the spec's preferred registration: the
      // client_id is an HTTPS URL to the client's own description, so nothing
      // is registered in advance. Adds client_id_metadata_document_supported
      // to the discovery metadata.
      cimd({
        // Pins the rules MCP 2026-07-28 requires (client_name, redirect_uris).
        metadataProfile: "mcp-2026-07-28",
        // Our Workers transport (see cimd-fetch.ts for why it differs from Node's).
        fetchClientMetadataResource: workersCimdFetch,
      }),

      // Companies (tenants), members and roles.
      organization(ORGANIZATION_OPTIONS),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof getAuth>;

/**
 * The auth secret, or an error. Without this check a missing secret is not an
 * error at all: Better Auth falls back to a built-in default that anyone can
 * read in its source code, and only refuses it when NODE_ENV is "production",
 * which Workers don't set. With a public secret, anyone could forge the signed
 * sign-in request and decrypt the token-signing keys. Better to fail loudly.
 */
export function requireSecret(env: { BETTER_AUTH_SECRET?: string }): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. " +
        "Set it with `npx wrangler secret put BETTER_AUTH_SECRET` (and in .dev.vars for local dev).",
    );
  }
  return secret;
}

export type Membership = { organizationId: string; role: string; organizationName: string };

/** The companies a user belongs to, oldest membership first. */
export async function listMemberships(db: D1Database, userId: string): Promise<Membership[]> {
  const { results } = await db
    .prepare(
      `select m.organizationId, m.role, o.name as organizationName
         from member m join organization o on o.id = m.organizationId
        where m.userId = ?
        order by m.createdAt`,
    )
    .bind(userId)
    .all<Membership>();
  return results;
}
