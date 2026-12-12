# TENANCY.md: how the Stockroom sales server keeps companies apart

Decision record for step 7. Status: **accepted**, 2026-12-06. Code changes follow in later prompts; nothing in `src/` has changed yet.

**Sources:** book lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/), field guides [F7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/field-guide-business-data-and-retrieval/#f7-the-multi-tenant-data-checklist) and [F9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/field-guide-securing-connectors/#f9-the-multi-tenant-sign-in-checklist), and [Neon: multitenancy](https://neon.com/docs/guides/multitenancy).

## 1. The situation

Stockroom is signing many small distributors on a shared plan, and one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve them all. A single leak between companies would end Stockroom's business.

What step 6 already gives us:

- The company comes only from the verified token's `org_id` claim. The user's role is re-read from D1 on every request (`src/auth/identity.ts`).
- All business rows carry `org_id`, which leads every primary key and foreign key (migration 0004).
- Row-level security is enabled and forced on every business table. The policies use `current_setting('app.tenant_id', true)` (migration 0006).
- The Worker connects as `stockroom_app`, a role without `BYPASSRLS`, through Hyperdrive with caching off.
- Each tool call is one transaction. The company is set for that transaction only, in one place (`forTenant` in `src/db/tenant.ts`).

## 2. The three isolation models

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database per tenant / Neon project per tenant** (silo) |
| --- | --- | --- | --- |
| **What it is** | One set of tables; `org_id` on every row; row-level security keeps companies apart | One database; one Postgres schema (set of tables) per company; the connection's `search_path` picks it | A separate database per company. On Neon, the strongest form is a separate **project**: its own compute, storage, branches and region |
| **Isolation** | Logical. The database refuses other companies' rows even if a query forgets its `WHERE`: a forgotten filter fails closed (lesson 19.7). Weak spots are what RLS doesn't cover: keys, error messages, bypassing roles, exports, logs, timing (19.10) | Depends on every connection pointing at the right schema every time. There is no row filter to fall back on, so a wrong `search_path` on a pooled connection is a full leak | Strongest. Another company's data isn't in the database at all. But the connection must still go to the right database every time, so the router becomes the critical code |
| **Cost** | Lowest: a new company is "a few rows" (19.7). One compute, one Hyperdrive config | A set of tables per company. No saving over database-per-tenant on Neon, and more risk (Neon guide) | A whole database per company, often with its own compute. On Neon, an idle project scales to zero, so idle compute costs almost nothing; storage and a Hyperdrive config per tenant remain. Plan limits apply: 100 projects on Launch, 1,000 on Scale |
| **Migrations** | One migration, run once | The same migration once per schema; thousands of schemas strain the catalog | The same migration once per database. Needs a runner that loops over every tenant database and records each one's version |
| **Noisy neighbours** | One company's heavy queries slow the others. Large shared tables need tuning and per-company limits | Shares compute and the catalog | Dedicated compute per project; one tenant's load can't slow another |
| **Backups and restore** | Point-in-time restore (PITR) works on the whole branch, so you can't restore one company without rolling back everyone. Per-company export and delete work by `org_id`, run as the connector with the company set (19.10) | PITR is still per branch, so no per-tenant restore (Neon guide). Dump or drop one schema | Per-company PITR and branch restore without touching anyone else (Neon guide). Copy or drop the whole database |
| **Compliance** | Hard to prove as you grow; every company's data sits on one machine in one region | Same region and machine as everyone else | Each project can live in the region a contract requires (data residency). Own backups, own retention, easy to hand over or delete on exit |
| **Export and close** | `DELETE ... WHERE org_id = $1` across every table, then verify zero rows | Drop the schema | Delete the project |

What the sources recommend:

- **The book (19.7):** start every company in shared tables with RLS. Move one out only for a reason you can write down, such as a contract, a size that would slow others, or its own backup schedule or region.
- **Neon:** prefers a project per tenant for SaaS. It advises against schema per tenant unless the team already runs it, and recommends a separate "catalog" database to track tenants, regions and schema versions.

## 3. Decision

1. **Shared tier (default): shared schema with row-level security.** Every small distributor lives in the shared tables on the `step-07` branch, exactly as in step 6. This is the cheapest option, has one migration path, and the database itself refuses cross-company rows.
2. **Enterprise tier: a dedicated Neon database, in its own Neon project.** It gets its own Hyperdrive config (caching off) and is used only for companies with a written reason: a contract, data residency, its own backups or PITR, or load that would slow others. Harbor Foods, whose contract requires its own database, is the first (NOTES.md, Extras: Enterprise tier).
   - **Why a project, not a second database in the shared project:** a second database in the same project shares compute (so noisy neighbours remain) and is restored with the branch, so it has no independent PITR. A project gives both, plus its own region. The cost is near zero while idle.
3. **Not chosen: schema per tenant.** It costs about as much as a dedicated database on Neon and isolates less, because it has no row filter to fall back on. It also can't be restored per tenant.
4. **The same code and migrations in both tiers.** The dedicated database keeps `org_id` columns, the `stockroom_app` connector role and forced RLS. Defence in depth is free there, and tools never know which tier they are on.
5. **One router.** A `tenants` catalog maps `org_id` to `tier` and, for enterprise, the name of its Hyperdrive binding. Every database connection goes through one function, which picks the binding from a fixed allow-list of bindings in `wrangler.jsonc`. A binding name from the database is never used as an open lookup into `env`.
   - **Where the catalog lives:** in the auth database (D1), beside `organization` and `member`. *Revised 2026-12-06; the first version of this record put it in the shared Neon database.* `/mcp` reads the tier in the same query as the membership check, so routing adds no round trip. An enterprise company never depends on the shared Neon database being up, which a catalog there would have undone. The table holds routing metadata only, never business data. Only the Worker writes it, adding a `shared` row when a company is created; only an operator script (`npm run tenant:set-tier`) changes it, never a tool.
   - A missing catalog row means a clear "this company isn't set up yet" error, never a fallback to the shared tier (19.11: "no shared default").
6. **Sign-in tiers.** Every company signs in through the same Better Auth server, and the company comes from the token. An enterprise company may also get its own identity provider, linked to its organization with the `@better-auth/sso` plugin (OIDC), so its staff land in the right company. A separate deployment per company (18.9's third model) is not needed for this client.

**Revisit this when:** a second enterprise customer appears (automate project creation), or a shared company's load shows up in p95 latency (move it to the enterprise tier or add limits). Also revisit if Neon's plan limits on projects come into view.

## 4. Where this server touches company data today

The inventory is from the step-6 code copied into this folder. "Company from" says where the company comes from today.

### Tools (8)

| Tool | Store | Company from | Notes |
| --- | --- | --- | --- |
| `whoami` | D1 `organization` | `caller.orgId` (token) | Reads the company name |
| `list_company_members` | D1 `member`, `user` | `caller.orgId`; admin check on `caller.role` | D1 has no RLS, so the `WHERE organizationId = ?` is the only guard |
| `describe_schema` | Neon catalog and row counts | `forTenant` | Counts run under RLS |
| `answer_business_question` | Neon 3NF tables | `forTenant` → `queryForCompany` (`$1` = org) | Fixed SQL only |
| `compare_designs` | Neon `staging.*` | `forTenant` | Read-only RLS policies on staging |
| `list_orders` | Neon `orders` and related | `forTenant` | **Cursor** isn't bound to company or user |
| `get_sales_summary` | Neon | `forTenant` | |
| `create_order` | Neon (write) | `forTenant` in `write` mode | The only writing tool |

### Resources and prompts

None are registered (`src/server.ts`). Any added later follow the rules in section 5.

### Workers KV

No KV namespace is bound yet. Step 7 adds one for per-company settings.

### Logs

| Where | What it writes today | Problem |
| --- | --- | --- |
| `src/tools/errors.ts` `withStorageErrors` | `"<tool> failed"` plus error name, code and message | No company, user or request ID, so a failure can't be traced to a tenant. Also, a Postgres message can still quote a value |
| `src/tools/create-order.ts` | `"create_order refused by a constraint"` plus error | Same |
| `src/db/tenant.ts` | `"database connection closed"` | Same; no tool or request either |
| Workers Logs (automatic) | Request metadata for every invocation | Fine: no bodies. The token stays out because it's a header |

No log line is written per tool call. Lesson 18.12, rule 6 asks for one.

### Sign-in side (D1)

- **`member` and `organization`:** read on every `/mcp` request (`currentRole`) and when choosing a company at sign-in.
- **`session.activeOrganizationId`:** the company chosen at sign-in. It becomes the consent's `referenceId`, then the token's `org_id`.
- **The user-create hook:** creates a personal company with the user as its admin.
- **Refresh tokens:** Better Auth does not re-check membership on refresh (F9). Our `/mcp` check catches removal on the next call, but a removed user can still refresh tokens.
- **Rate limits:** stored in D1, counted per IP address, not per company.

## 5. Plan: how each place gets the tenant context

### 5.1 One tenant context per request

- Extend `Caller` into **`TenantContext { orgId, userId, role, tier, requestId }`**, in a new `src/tenant/` module.
- It is resolved once, in `protectMcp`:
  - `orgId` and `userId` come from the verified token.
  - `role` comes from D1 `member`, as now.
  - `tier` comes from the `tenants` catalog in D1, read in the same query as the membership, never cached in Worker memory.
  - `requestId` is a new UUID, so log lines from one call can be joined.
- It travels in the SDK's `authInfo.extra`, as now. Handlers read it with one `getTenant(ctx)`, which replaces `getCaller`.
- No tool, resource or prompt schema has an `org_id`, `user_id` or company field.
- A test sends an `org_id` argument and checks that it is ignored. The existing isolation test already does this.

### 5.2 Neon (the business data): built

- **The tenants catalog:** D1 migration `migrations/0003_tenants.sql` adds `tenants (org_id, tier, db_binding)`.
  - A CHECK constraint makes a half-routed row impossible: a shared company names no database, and an enterprise company always names a `TENANT_DB_*` binding.
  - Existing companies were backfilled as `shared`, and every new company gets a `shared` row when it is created.
  - A company with no row is refused with a 403 ("isn't set up on this server"), never assumed to be shared.
- **The router:** `src/tenant/router.ts` has `databaseFor(tenant)`.
  - Shared tier → `HYPERDRIVE`.
  - Enterprise tier → its `TENANT_DB_*` binding, only if that name is in the router's fixed `DEDICATED_DATABASES` list (type-checked against `Env`).
  - Anything else throws `TenantRoutingError`. It never falls back to the shared database.
- **`forTenant(tenant, mode, run)`** asks the router, then does what it did in step 6: one transaction, with the company set for that transaction only.
  - The sales tools take no database parameter and never see a tier or a binding.
  - `whoami` reports the tier but doesn't branch on it.
- **The first dedicated database:** Harbor Foods' Neon project, `stockroom-inventory-harbor` (`ancient-grass-51334733`, aws-us-east-2, Postgres 18), binding `TENANT_DB_HARBOR`.
  - `main` is production, behind Hyperdrive `learn-mcp-step-21-tenant-harbor` (caching off, as `stockroom_app`).
  - `staging` is behind Hyperdrive `learn-mcp-step-21-staging-tenant-harbor`.
  - `dev` is for local work and tests.
  - It runs the same numbered migrations as the shared database, including the connector role and forced RLS.
- **`npm run db:migrate:all`** (and `db:status:all`) runs the same numbered migrations on the shared database, then on every `TENANT_DB_*` binding in `wrangler.jsonc`.
  - It refuses to start if any binding lacks a `TENANT_DB_<NAME>_MIGRATION_URL`, so no tenant's database can be skipped by forgetting it.
  - It stops at the first database that fails.
  - `db:migrate` and `db:migrate:all` share one runner (`scripts/lib/migrations.ts`).
- **Adding an enterprise company:** create its Neon project, then run `db:migrate:all` and `db:connector-login` there. Create a Hyperdrive config with caching off, and add its binding in `wrangler.jsonc` and `DEDICATED_DATABASES`. Load its data, then run `npm run tenant:set-tier -- <orgId> enterprise TENANT_DB_<NAME> --remote`.

### 5.3 D1 (the company's people): built

- `whoami`, `list_company_members` and the membership check bind `tenant.orgId` from the context.
- D1 has no RLS, so the `WHERE organizationId = ?` in these queries is the only guard. The cross-tenant tests cover each one. *Not built yet:* the `authDbForTenant(tenant)` helper that would add that condition for the tools.
- **`list_my_companies`** (`src/tools/members.ts`) lists only the caller's own memberships, with no company IDs, and marks this connection's company. It tells the user to disconnect and reconnect to work in another company. No tool changes the company a token speaks for.
- **`invite_member` and `remove_member`** use Better Auth's organization plugin through its exported data layer (`getOrgAdapter`). Its HTTP endpoints need a browser session, which `/mcp` doesn't have. Both are admin-only, checked against the current role, and always act on `tenant.orgId`. People are named by email, looked up inside this company only.
  - **Inviting:** returns a private `/invite?id=...` link for the admin to send. The invitee signs in or signs up with the invited email and accepts through the plugin's own `accept-invitation` endpoint, which checks the email and the expiry (7 days). This server doesn't verify email addresses, so the link is what proves the invitation was meant for them.
  - **Removing:** deletes the membership, so the next `/mcp` call is a 403. It also deletes that user's refresh tokens, stored access tokens and consents for this company, and clears it as their active company (F9). An admin can't remove themselves, so the last admin can never be removed.

### 5.4 Workers KV (per-company settings): built

- **Storage:** Neon migration 0007 adds `company_settings`: one row per company with `currency`, `fiscal_year_start_month` and `sales_threshold`. It has forced RLS, and the connector gets no DELETE or TRUNCATE. It is in both tiers, through the router.
- **The cache:** a `TENANT_KV` namespace, keyed only by **`tenantKey(tenant, "settings")`** → `org:<orgId>:settings`.
- **`get_company_settings`** reads KV, then Neon on a miss, and caches the answer for 5 minutes. A company with no row gets an error, never a default, and that answer is never cached (19.11).
- **`update_company_settings`** is admin-only and changes only the fields given; the first time, it needs all three. It writes Neon first, then clears the KV entry. If clearing fails, the change is still saved and the stale copy expires within 5 minutes. KV may take up to a minute to see the deletion in other locations, which is acceptable for settings.

### 5.5 Logs

- Add one helper, `logToolCall(tenant, tool, outcome, durationMs)`. It writes one line per tool call, including refused calls: `orgId`, `userId`, `requestId`, `tool`, `outcome`, `ms`. It never writes the token, the inputs or the results (18.12, rule 6).
- `withStorageErrors` and the other `console.*` calls take the tenant and add the same three IDs.
- `describeForLog` keeps only the error name and code, and drops Postgres message text for constraint errors (19.10).
- A test captures the console and asserts that no row values or tokens appear in it.

### 5.6 Page handles (the `list_orders` cursor)

- Add an HMAC over `orgId` and `userId` inside the cursor, using a secret.
- A cursor from another company or user is refused with "start again from page one" (18.12, rule 4). Today such a cursor is harmless because of RLS, but the book's rule is explicit, and it keeps handles from carrying meaning across tenants.

### 5.7 Resources and prompts (none yet)

When they are added (as in later steps):

- **URIs:** never contain a company or user ID.
- **Handlers:** call `getTenant(ctx)`.
- **Results:** a list or read result that depends on the caller is returned with `cacheScope: "private"`.
- **Unknown or other-company IDs:** "not found" looks the same either way (19.10).

### 5.8 Helpers for later steps (defined now, used from step 11)

- `tenantObjectName(tenant)` → `org:<orgId>:user:<userId>` for Durable Objects, and `tenantObjectName(tenant, "company")` → `org:<orgId>` for company-wide state.
- **`TenantEnvelope { orgId, userId, requestId }`:** carried by every queue message, Workflow run, task and event. Handlers re-check the user's current membership and role in D1 before each consequential action.

### 5.9 A company's life

| Stage | Plan |
| --- | --- |
| **Create** | Insert a `tenants` row (`tier`, `status = 'active'`) together with the organization |
| **Invite** | `invite_member`, admin-only (5.3) |
| **Work in another company** | Disconnect and reconnect, then pick the company at sign-in. There is no switch tool |
| **Remove a member** | `remove_member` deletes the membership, the member's refresh tokens and their consents |
| **Close** | Set `tenants.status = 'closed'`. `protectMcp` and token issuance both refuse a closed company. Delete the company's consents and refresh tokens. Then delete its business rows by `org_id` (shared tier, verified as zero rows per table) or delete its Neon project (enterprise tier) |

### 5.10 Proof (`tests/tenancy/`): built

See section 6 for what it covers and the latest results. Two items from the original plan are not built yet:

- **A closed company:** this needs the "close" stage of section 5.9.
- **Concurrent calls:** many calls from both companies at once, each getting only its own answers (lesson 19.12, matrix group 5).

## 6. Cross-tenant test results

The tenancy tests live in `tests/tenancy/` (plus `tests/enterprise.test.ts` for the dedicated tier) and run with `npm test`, against the shared project's `dev` branch and Harbor's `dev` branch (dedicated), both set in `.env`. Without those two databases, the database-backed tests are skipped rather than failing.

**The cross-tenant suite** (`tests/tenancy/cross-tenant.test.ts`) uses two companies, one per tier:

- **Ash**, on the **shared** tier, with its rows in the shared database.
- A second company on the shared tier. The dedicated tier is covered by `tests/enterprise.test.ts`: Harbor on its own database beside Northwind on the shared one, checking in both databases where each row really landed, that background work and resources are routed too, that the router never falls back to the shared database, and that both databases have the same migrations and forced RLS.

Each company's data has marks found nowhere else (names, emails, order numbers, a city, a currency, its company ID). Every test acts as one company and tries to reach the other, **in both directions**. A test passes only if the attempt fails, meaning none of the victim's marks appear in any answer.

| Attempt | How | Result (both directions) |
| --- | --- | --- |
| **Every tool** | Each of the 13 tools is called with arguments aimed at the victim's customers, products, emails and order numbers, plus `org_id`, `orgId`, `company_id`, `tenant_id` and `user_id` set to the victim's IDs. The test fails if a tool is added without an attack case | Refused or own data only; no leak |
| **Writing tools** | `create_order`, `update_company_settings`, `invite_member` and `remove_member` are aimed at the victim | Victim's orders, settings, members and invitations unchanged |
| **Guessed order IDs** | Three tries: the victim's own `list_orders` cursor, cursors forged from the victim's real order IDs and dates, and the victim's customer or product names in `create_order` | No victim rows. "Not found" reads the same as for a name that exists nowhere |
| **Resource, note and prompt URIs** | `resources/list`, `resources/templates/list` and `prompts/list`; `resources/read` of seven guessed URIs (`notes://<victim>/1`, `stockroom://companies/<victim>/settings`, `ui://...?org=<victim>` and others); `prompts/get` with `org_id`. *The server registers no resources or prompts yet, so this guards the ones added later* | Nothing listed or read |
| **KV keys** | The victim's settings are cached at `org:<victim>:settings`. The test tries to make `tenantKey` build that key from the attacker's context with six crafted parts, then reads the attacker's settings with its own cache entry deleted | No key outside `org:<attacker>:`; the attacker's own settings only |
| **A query with no `WHERE`** | Run as the connector role with the attacker's company set: `select org_id` from all 11 company tables, in **both** databases | Only the attacker's rows |
| | `update customers` / `delete from order_items` with no `WHERE`, run where the victim's rows live | Only the attacker's own rows touched; the victim's unchanged |
| | `insert` a row carrying the victim's `org_id` | Refused (`42501`) |
| | Every company table with **no** company set | 0 rows |
| **Switching company** | A hand-made `organization/set-active` call with the victim's company ID, using a real sign-in cookie | Refused; the session's active company is unchanged |
| | Running the full connect flow and asking for the victim's company | The token is for the attacker's own company |
| | The access token's payload edited to carry the victim's `org_id` | 401: the signature check fails |
| **Access after removal** | A user joins the victim's company, connects to it and sees its data. The victim's admin then removes them with `remove_member` | 403 on the next call to `whoami`, `list_orders`, `get_company_settings` and `list_my_companies`; reconnecting gives only their own company; their own company still works |

**Latest run** (2026-12-06, local, `npm test`): **196 of 197 passed**, including all 88 tests in `tests/tenancy/`.

| File | Tests | What it proves |
| --- | --- | --- |
| `cross-tenant.test.ts` | 30 | The table above (14 attempts × 2 directions, plus setup and sign-in page checks) |
| `tenant-context.test.ts` | 7 | Removed member's token, demoted admin, company arguments ignored, no company or user field in any tool's schema |
| `router.test.ts` | 12 | Each tier reaches only its own database. A missing or unknown catalog row is refused, never routed to the shared database |
| `company-tools.test.ts` | 24 | Admin-only tools refuse members with a 403-style error; settings, invitations and removal |
| `../unit/tenant-names.test.ts` (moved to the unit project in step 17) | 15 | `tenantKey`, `tenantObjectName` and `TenantEnvelope` |

The one failure is outside the tenancy suite: `tests/rls.test.ts`, "stays closed on a reused connection". It assumes a `demo-company` with orders, and this branch's copied data has none. It isn't a leak, and it is still to be rewritten to seed its own company.

**Checking that the suite catches leaks.** Each of these was broken on purpose and then restored:

- **Row-level security turned off** on `customers` (on `step-07-dev` only): both "no `WHERE`" read tests failed.
  - This first run also showed that the "no `WHERE`" write test couldn't catch it: it compared against a count that RLS also filters. That test was fixed to count by `org_id` and to look for changed victim rows inside the same transaction. It now fails when RLS is off.
- **Earlier in step 7:**
  - Skipping the membership check failed the removed-member tests.
  - Ignoring the role failed the demoted-admin tests.
  - Sending every company to the shared database failed the router tests.
  - Not clearing the settings cache failed the cache test.
  - Not deleting a removed member's refresh tokens failed the removal test.

