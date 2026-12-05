# Step 06 notes

**Live MCP URL:** https://learn-mcp-step-06.osaid-mcpserver.workers.dev/mcp

The step 5 sales server, made ready for paying customers: Hyperdrive in front of Neon, a production and a dev branch, a least-privilege connector role, paginated list and summary tools, a transactional write tool, and row-level security on every company table, proved by a data matrix.

## Databases and roles

| | Production | Development |
| --- | --- | --- |
| Neon branch | `step-06` (from `step-05`) | `step-06-dev` (from `step-06`) |
| Worker connects as | `stockroom_app` through Hyperdrive `learn-mcp-step-06` (direct endpoint, caching off) | `stockroom_app`, pooled endpoint (`.env`) |
| Migrations run as | `neondb_owner` | `neondb_owner` (`.env`) |
| Migrations applied | 0001 to 0006 | 0001 to 0006 |

- `stockroom_app` is created in SQL (migration 0005), because roles made in the Neon console or CLI get `BYPASSRLS` through `neon_superuser`. It can read and write the business tables and read the staging tables, nothing else. Its password is set per branch by `npm run db:connector-login`, never in a file Git tracks.
- Database URLs live in `.env`, not `.dev.vars`: every `.dev.vars` value becomes a Worker binding under `wrangler dev`, and the Worker must never hold the owner's connection string.

## Row-level security (migration 0006)

- All ten company tables (five in `public`, five in `staging`) have RLS enabled and forced, with one policy for `stockroom_app`: `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)` (staging: `SELECT` only).
- `forTenant` (`src/db/tenant.ts`) is the only place the Worker opens a database connection. It sets the company from the verified token with `set_config('app.tenant_id', $1, true)` inside each tool call's transaction. The `true` makes it local to the transaction, so a pooled connection never carries one company's setting into the next request.
- It fails closed: with no company set, every table is empty and nothing can be written (also on a reused connection, where the setting reads as `''`).

### Gaps closed (lesson 19.10)

| Gap | How it is closed | Checked by |
| --- | --- | --- |
| A "not found" that reveals another company's row exists | Same words for missing and other-company customers, products and list filters | data matrix, layer 3 |
| `SECURITY DEFINER` functions | None exist; the owner's new functions are not executable by `PUBLIC` by default (`alter default privileges revoke execute on functions from public`) | `rls.test.ts` |
| Views running as their owner, materialized views | None exist; the connector gets no rights on new objects | `rls.test.ts` |
| `TRUNCATE` (ignores RLS) | Revoked from both roles (migration 0005) | `rls.test.ts` |
| Key clashes revealing rows | The company is the first column of every primary and unique key | `rls.test.ts` |
| Rows in logs and errors | Tool errors are generic; logs get only an error's name, code and message, never pg's `detail` (which quotes row values) | code review (`src/log.ts`) |
| A cache serving one company's answer to another | Hyperdrive query caching off | `wrangler hyperdrive get` |

One thing found on the way: `alter default privileges in schema ... revoke` does nothing, because per-schema defaults can only add rights. The global form is needed; the test caught it.

## Data matrix (lesson 19.12)

`test/data-matrix.test.ts` seeds two companies, Aardvark and Bobcat, with one row in every company table, then acts as Bobcat at three layers. Every layer also checks Bobcat still sees its own row.

1. **Tables**, as the connector role: read, update, delete, move and insert across the line, on every table.
2. **Fixed queries**, every query in `src/db/` run as the owner (which bypasses RLS) for Bobcat. This tests each query's own `WHERE org_id = $1` with RLS out of the picture.
3. **Tools**, every MCP tool called as Bobcat's signed-in user.

### Planted bugs

Each was planted, run against the matrix, and removed (all on `step-06-dev`).

| Planted bug | Caught by | What failed |
| --- | --- | --- |
| 1. `list_orders` query without `org_id = $1` | Layer 2 | Bobcat's list held 50 orders from other companies. Layer 3 still passed: RLS hid the bug from users, which is why layer 2 tests the code on its own |
| 2a. Orders policy `WITH CHECK (true)` | Layer 1, and `rls.test.ts` | Bobcat could insert an order for Aardvark |
| 2b. Orders policy with no `WITH CHECK` at all | `rls.test.ts` only | Behaviour stayed safe: Postgres reuses `USING` for writes when `WITH CHECK` is left out. The catalog test still flags it, because the check should be written out |
| 3. `get_sales_summary` querying outside `forTenant` | Layer 3 | No company set, so RLS showed nothing: Bobcat's summary had 0 orders. It fails closed, but users get wrong answers, and the "sees its own row" check catches that |

## Tests

109 tests in 9 files, all passing against `step-06-dev` (`npm test`).

## Deployment

| Piece | Where |
| --- | --- |
| Worker | `learn-mcp-step-06` (step 5's Worker stays live beside it) |
| Business database | Neon branch `step-06`, migrations 0001 to 0006, through Hyperdrive `learn-mcp-step-06` as `stockroom_app` |
| Auth database | D1 `learn-mcp-step-06-auth`, its own. It was first copied from step 5's, then emptied on 2026-12-06 so step 6 starts with fresh sign-ups (the step-06 Neon branch was emptied too, then seeded for the new company from step 5's demo data). Sharing step 5's failed: Better Auth encrypts signing keys with `BETTER_AUTH_SECRET`, so step 6 (another secret) couldn't sign tokens |
| Secrets | `BETTER_AUTH_SECRET` only (its own value, not the local one). No database URL: the Worker reaches Neon only through the `HYPERDRIVE` binding |
