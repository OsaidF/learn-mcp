# Step 07 notes

**Live MCP URL:** https://learn-mcp-step-07.osaid-mcpserver.workers.dev/mcp

The step 6 sales server, made multi-tenant by design. Each request gets one tenant context (company, user, current role, tier), taken from the verified token. A tenant router sends shared-tier companies to the shared tables and an enterprise company to its own Neon database. The server also has company tools (settings, invitations, removal), helpers for tenant-scoped names, and a cross-tenant test suite that tries every way across the line, in both directions.

The full decision record, the comparison of isolation models and the latest test results are in [TENANCY.md](TENANCY.md).

## The decision

| Kind of company | Isolation model | Where its data lives |
| --- | --- | --- |
| Most companies (small distributors) | Shared schema with row-level security | Neon project `learn-mcp`, branch `step-07`, through Hyperdrive `learn-mcp-step-07` |
| Enterprise (the large retailer) | A dedicated Neon database, in its own Neon project | Neon project `learn-mcp-tenant-retailer`, branch `main`, through Hyperdrive `learn-mcp-step-07-tenant-retailer` |

- **Schema per company was rejected.** On Neon it costs about the same as a dedicated database but isolates less, since there is no row filter to fall back on, and it can't be restored per company.
- **Why the enterprise database has its own project** rather than being a second database in the shared project: its own compute (no noisy neighbours), its own point-in-time restore, and a region a contract may require. An idle project scales to zero, so it costs almost nothing while unused.
- **Both tiers run the same code and migrations.** The dedicated database still has `org_id` columns, the `stockroom_app` role and forced row-level security.
- **The tenants catalog is in D1, not Neon.** That changed from my first plan: it's read in the same query as the membership check (no extra round trip), and the enterprise company never depends on the shared database being up. It holds routing data only, never business data.

## What changed from step 6

### Setup (copied from step 6, then renamed)

- **The code:** copied without `README.md`, `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`, step 6's `.env` or its screenshots. The Worker, package and MCP server are renamed `learn-mcp-step-07`.
- **Neon:** branch `step-07` (from `step-06`, production) and `step-07-dev` (from `step-07`, local work and tests). The `stockroom_app` password was set again on each new branch, so step 6's still works.
- **Database settings:** as in step 6, the database URLs are in `.env`, not `.dev.vars`, so the Worker never sees the owner role. In production the Worker reaches Neon only through Hyperdrive, so there is no connection-string secret.
- **Its own auth database:** D1 `learn-mcp-step-07-auth`, copied from step 6's (users, accounts, companies, members). Step 6's signing keys, sessions, rate limits and OAuth clients and tokens were left out, because Better Auth encrypts its signing keys with `BETTER_AUTH_SECRET` and step 7 has its own secret.

### The tenant context (`src/tenant/context.ts`)

- **Resolved once:** `resolveTenant` builds `{ orgId, userId, role, tier, dbBinding, requestId }` once per request, during the `/mcp` token check.
  - The company and user come only from the verified token.
  - Membership, role and tier come from D1 in one query, on every request.
- **Refused before any tool runs (403):** a removed member, an unknown role, or a company with no tenants row.
- **In the handlers:** every tool reads the context with `getTenant(ctx)`, and `hasRole(tenant, "admin")` decides what a call may do. Membership decides which company's data a call may touch; the role decides what it may do there.
- **No company or user inputs:** no tool, resource or prompt takes a company or user ID; a test scans every tool's input schema for one.

### Tenant-scoped names (`src/tenant/names.ts`)

- **`tenantKey(ctx, ...parts)`** builds KV keys as `org:<orgId>:...`. It refuses parts containing `:` or other unsafe characters, and keys over KV's 512-byte limit.
- **`tenantObjectName(ctx)`** gives `org:<orgId>:user:<userId>`, and `tenantObjectName(ctx, "company")` gives `org:<orgId>`, for Durable Objects from step 11.
- **`TenantEnvelope`** is `{ orgId, userId, requestId }`, for queue messages, Workflow runs, tasks and events. It deliberately carries no role, so background work re-checks the current one.

### The tenant router (`src/tenant/router.ts`)

- **The catalog:** D1 migration `0003_tenants.sql` adds `tenants (org_id, tier, db_binding)`.
  - A check constraint makes a half-routed row impossible. My first version let an enterprise company have no database, because SQL lets a check pass on NULL; a test caught it before it went anywhere.
  - Existing companies were backfilled as `shared`, and each new company gets a `shared` row when it's created.
- **Routing:** `databaseFor(tenant)` sends the shared tier to `HYPERDRIVE`, and the enterprise tier to its `TENANT_DB_*` binding, but only if that name is in a fixed list in the code. Anything else is an error, never a fallback to the shared database.
- **`forTenant(tenant, mode, run)`** asks the router, then does what it did in step 6: one transaction, with the company set for that transaction only. No tool receives a database, a tier or a binding.

### Company tools

| Tool | Who | What it does | Annotations |
| --- | --- | --- | --- |
| `list_my_companies` | anyone | Lists the user's companies and roles and marks this connection's company; says to reconnect to work in another. No company IDs in the output | read-only |
| `get_company_settings` | anyone | Currency, fiscal year start month, large-sale threshold. Read from KV, or from Neon on a miss; "not set up yet" if the company has none (no defaults) | read-only |
| `update_company_settings` | admins | Changes the given fields (all three the first time), writes Neon, then clears the KV entry | destructive, idempotent |
| `invite_member` | admins | Returns a private `/invite?id=...` link, valid for 7 days. The same email and role again gives the same link | additive, idempotent |
| `remove_member` | admins | Removes a member by email. They get a 403 on their next call, and their refresh tokens, access tokens and consents for this company are deleted. An admin can't remove themselves | destructive, idempotent |

- **Members** get the same `Forbidden (403): only company admins can ...` from every admin tool.
- **Invites and removal** use Better Auth's organization plugin through its exported data layer (`getOrgAdapter`), because its HTTP endpoints need a browser session and `/mcp` has an OAuth token. The invitee accepts on the new `/invite` page through the plugin's own accept endpoint, which checks the email and the expiry. The server doesn't verify email addresses, so the private link is what proves the invitation was meant for them.
- **Settings** live in a new `company_settings` table (Neon migration `0007`, forced row-level security, no DELETE or TRUNCATE for the connector). They are cached in Workers KV under `tenantKey(ctx, "settings")` for up to 5 minutes.

### Migrations and scripts

| Script | What it does |
| --- | --- |
| `npm run db:migrate:all` / `db:status:all` | Runs the same numbered Neon migrations on the shared database and every `TENANT_DB_*` database in `wrangler.jsonc`. It refuses to start if any database's URL is missing, and stops at the first failure. Shares one runner (`scripts/lib/migrations.ts`) with `db:migrate` |
| `npm run tenant:set-tier -- <orgId> shared\|enterprise [TENANT_DB_<NAME>] [--remote]` | Moves a company between tiers in the catalog. For the operator only, never a tool. Changes routing only; copy the company's data first |

Migrations applied: Neon `0001` to `0007` on `step-07`, `step-07-dev`, and the retailer's `main` and `dev`; D1 `0001` to `0003` on `learn-mcp-step-07-auth`.

## Tests

`npm test`: **196 of 197 pass** against `step-07-dev` and the retailer's `dev` branch. All 88 tenancy tests are in `tests/tenancy/`:

| File | Tests | What it proves |
| --- | --- | --- |
| `cross-tenant.test.ts` | 30 | Ash (shared) and Birch (dedicated) attack each other in both directions: every tool, guessed order IDs and cursors, resource, note and prompt URIs, KV keys, queries with no `WHERE` in both databases, switching company, and access after removal. Every attempt fails |
| `tenant-context.test.ts` | 7 | Removed member's token, demoted admin, company arguments ignored, no company or user field in any tool |
| `router.test.ts` | 12 | Each tier reaches only its own database; a bad catalog row is refused |
| `company-tools.test.ts` | 24 | 403s for members, settings and cache, invite → accept → connect, removal |
| `names.test.ts` | 15 | The name helpers |

**Checking that the tests catch leaks.** Each of these was broken on purpose, caught, and restored:

- turning off row-level security on `customers` (on `step-07-dev` only);
- skipping the membership check, or ignoring the role;
- sending every company to the shared database;
- not clearing the settings cache;
- not deleting a removed member's refresh tokens.

The row-level security check also exposed a weak test: a write test compared against a count that RLS also filters, so it couldn't see RLS being off. It now counts by `org_id` and catches it.

**The one failing test:** `test/rls.test.ts`, "stays closed on a reused connection". It assumes a `demo-company` with orders, and this branch's copied data has none. It isn't a leak. The test still needs rewriting to seed its own company.

## Deployment

| Piece | Where |
| --- | --- |
| Worker | `learn-mcp-step-07` (step 6's Worker stays live beside it) |
| Shared-tier database | Neon `learn-mcp` / `step-07`, through Hyperdrive `learn-mcp-step-07` (binding `HYPERDRIVE`, caching off, as `stockroom_app`) |
| Dedicated database | Neon `learn-mcp-tenant-retailer` / `main`, through Hyperdrive `learn-mcp-step-07-tenant-retailer` (binding `TENANT_DB_RETAILER`, caching off, as `stockroom_app`) |
| Auth database and tenants catalog | D1 `learn-mcp-step-07-auth` |
| Settings cache | Workers KV `learn-mcp-step-07-tenant-kv` (binding `TENANT_KV`) |
| Secrets | `BETTER_AUTH_SECRET` only, its own random value |

## Trying it: two users in two companies

| | Company A (shared tier) | Company B (enterprise tier) |
| --- | --- | --- |
| Person | Person 1, admin, connected in Claude | Person 2, admin, connected in ChatGPT; also a member of Company A by invitation |
| Orders | 360, SO-1001 to SO-1360, in the shared database | 360, RTL-1001 to RTL-1360, in the retailer database (seeded from the demo data, then renumbered so the two companies' order numbers never overlap) |

What to try:

- **Listing orders:** each company sees only its own (SO- versus RTL-).
- **Changing settings:** works as an admin. As a member it is refused with `Forbidden (403)`, for example Person 2 connected to Company A.
- **Changing company:** a connection always works in one company. To switch, disconnect and reconnect, then choose the company on the sign-in page.
- **Another company's order number:** gets "not found", the same as an order that doesn't exist.

**How to tell which database a company's queries reached:**

- **Hyperdrive metrics:** in Cloudflare → Hyperdrive, each config's **Metrics** tab counts the queries it carried.
- **Neon compute:** the retailer project's compute wakes up only when Company B uses a tool.
- **Where writes landed:** run `select org_id, currency from company_settings` in each project's SQL Editor. Each company's row is only in its own database.
- **`whoami`:** reports the tier.

**ChatGPT and Claude differ on order lookups.** No tool looks an order up by number: `list_orders` filters by date, customer and product, and shows the number, items and total for each order. Claude pages through `list_orders` until it finds the number. ChatGPT said there was no tool for it until it was told to page through `list_orders`. It's the same server with the same isolation; only the model's persistence differs.

## Not built yet

- **`get_order`:** a lookup by order number, so finding an order takes one call in every client.
- **Closing a company:** that stage of its life cycle (TENANCY.md 5.9), and the matching cross-tenant test.
- **A concurrency test:** many calls from both companies at once, each getting only its own answers.
- **Per-call log lines** with company, user, request ID, tool, outcome and duration (TENANCY.md 5.5). Error logs don't carry the company yet.
- **A signed `list_orders` cursor** bound to company and user (TENANCY.md 5.6). It is harmless today because of row-level security, but the book asks for it.
- **An `authDbForTenant` helper:** D1 queries add the company in their own `WHERE`, so the cross-tenant tests are their guard.
- **Per-company rate limits:** sign-in limits still count per IP address.
- **Optional:** per-company single sign-on with `@better-auth/sso`.

## Screenshots

`claude.png` and `chatgpt.png`: the two-company run above. Each client works in its own company (Company A in Claude, Company B in ChatGPT), and each refuses to show the other company's data.
