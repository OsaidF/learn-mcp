# Step 04 notes

**Live MCP URL:** https://learn-mcp-step-04.osaid-mcpserver.workers.dev/mcp

**Project defence video:** https://youtu.be/mvpjklYGEHY

Step 3's notes server now requires sign-in. When someone adds the connector in Claude or ChatGPT, they sign in with OAuth. Every call to `/mcp` then carries a token that says who the user is and which company they connected for. Each user sees only their own notes.

## What was built

| Piece | How |
| --- | --- |
| Authorization server | Better Auth inside the same Worker (`/api/auth/*`), with its data in Cloudflare D1 (`learn-mcp-step-04-auth`, migrations in `migrations/`) |
| Sign-in | Email and password (12+ characters), on server-rendered pages: `/sign-in`, `/select-company` (only shown if the user belongs to more than one company) and `/consent` |
| Discovery | `/.well-known/oauth-protected-resource/mcp` (RFC 9728) points to the authorization server metadata (RFC 8414) |
| Client registration | **CIMD** preferred: the client ID is an HTTPS URL to the client's own metadata, fetched by a hardened Workers transport (`src/auth/cimd-fetch.ts`). **DCR** kept only as the fallback the 2026-07-28 spec still allows, and only for public clients |
| Tokens | Authorization code with PKCE (S256). Access tokens are JWTs whose audience is exactly `…/mcp` (RFC 8707) and that carry the chosen company as `org_id` |
| Protecting `/mcp` | No or invalid token → `401` with `WWW-Authenticate: Bearer resource_metadata="…"`, which is what starts sign-in in Claude and ChatGPT. Wrong audience, expired or forged tokens are refused |
| Companies and roles | Better Auth's organization plugin. Every new user gets a personal company and is its `admin`; other people join as `member` |
| Tenant context | `userId` and `orgId` come only from the verified token. The **role** is looked up in D1's `member` table on every request, so a removal or demotion takes effect on the next call (403 if no longer a member). No tool takes a user or company ID as input |
| Per-user notes | KV keys are `org:<orgId>:user:<userId>:note:<noteId>`, and listing reads only that prefix |
| New tools | `whoami` (the caller's user, company and role) and the admin-only `list_company_members` (members get a clear "Forbidden (403)" tool error) |

## Which registration Claude and ChatGPT use

Both use **CIMD** with this server, because the discovery metadata says `client_id_metadata_document_supported: true` and lists `none` as a token auth method. ChatGPT's client ID is `https://chatgpt.com/oauth/client.json`. They fall back to DCR only on servers without CIMD.

## Security review (fixed and deployed)

1. **Secret:** without `BETTER_AUTH_SECRET`, Better Auth would quietly use a public default secret, because Workers don't set `NODE_ENV=production`. `requireSecret()` now refuses to start without a secret of at least 32 characters.
2. **Rate limiting:** it was off for the same reason. Now it's on, with counts stored in D1 (`0002_rate_limit.sql`) and keyed on `cf-connecting-ip`, which visitors can't fake. Sign-in and sign-up allow 3 tries per 10 seconds per IP. Checked live: `401 401 401 429`.
3. **Consent page:** a DCR app's name is labelled **"Unverified name"**, because anyone can register an app called "Claude". CIMD apps show their verified domain. The page always shows where the result will be sent.
4. **DCR:** only public clients (`token_endpoint_auth_method: "none"`) can register; requests for confidential clients get `400 invalid_client_metadata`.
5. **CIMD fetch:** HTTPS only, public hostnames only, no redirects, 5-second timeout, and the body is read as a stream that stops at 64 KiB.
6. **Pages:** strict CSP with a script nonce, `frame-ancestors 'none'`, `no-store`, `no-referrer`, `nosniff`.

Already fine: exact-match HTTPS redirect URIs, no codes sent to unregistered redirects, PKCE required, `/mcp` rejects other websites' `Origin`, cookies are `HttpOnly` and `SameSite=Lax`, and the auth endpoints send no CORS headers.

## Trade-offs I accepted

- **Emails aren't verified**, because there's no email service yet. That's harmless while a sign-up only creates the user's own personal company. Before building invitations, require a verified email.
- **Changing the secret signs everyone out** and makes the stored token-signing keys unreadable, so plan a secret change as a deliberate event.
- **Workers can't pin DNS** for the CIMD fetch the way Better Auth's Node.js transport does. A Worker's outbound fetch can't reach private networks anyway, so the URL checks above cover what pinning protects against.
- **Notes from step 3 aren't migrated:** this step uses a new, empty KV namespace.

## Tests

`npm test`: 89 tests in 5 files. They cover discovery, the full OAuth flow, 401 and 403 responses, demotion and removal, user A unable to read user B's notes, a member unable to call `list_company_members`, and every security fix above.

## Screenshots

- `claude.png`: signed in and using my notes in Claude
- `chatgpt.png`: signed in and using my notes in ChatGPT
- `Consent Screen.png`: the consent page
