# Step 21 notes: Stockroom Inventory

**Live `/mcp` URL:** _not deployed yet_ (production Worker: `learn-mcp-step-21`)

Stockroom Inventory is an AI-native inventory and purchasing app for small distributors and retailers. Staff run the stockroom by asking Claude or ChatGPT, and the model picks the screen from their intent.

## Client needs (design interview, 2026-12-11)

| Question | Answer | Leads to |
| --- | --- | --- |
| How does stock and price data arrive? | Both: large CSV/spreadsheet files, and by hand | Queues for bulk import, plus single-record tools |
| What happens after a PO is created? | A manager approves it in the chat. No reminders or chasing | No Workflows; approval is a confirmed tool call |
| How is it sold? | Self-serve to many SMBs, found in the Claude and ChatGPT directories | Self-serve billing and a directory listing |
| Per-company reorder rules? | Yes, written procedures (prose), not just numbers | Skills over MCP: a shared skill plus a per-company playbook |
| Questions about supplier documents? | Yes, but only a few short pages per company | Resources, not vector search |
| Alerts? | Pushed when something happens | Events, with a polling fallback |
| SSO or a dedicated database? | A current customer requires a dedicated database. Nobody requires SSO yet | Enterprise tier, no SSO |

## Architecture (Core)

### Tenants and roles

- A company is a Better Auth **organization**. Sign-in data lives in a new D1 database for this product.
- The company (`orgId`), user, role and tier are resolved once per request by the tenant module carried over from step 7. The company comes only from the verified token. Membership and role are re-checked against the database on every request. No tool takes a company or user ID as input.
- Roles:

| Role | Can do |
| --- | --- |
| `staff` | View stock, suppliers and POs; record receipts, counts and small adjustments; create and submit draft POs; start imports |
| `manager` | Everything staff can do, plus approve or cancel POs, edit products, suppliers and reorder points, make adjustments above the company threshold, view the KPI dashboard and edit the company playbook |
| `owner` | Everything a manager can do, plus members, company settings and billing |

- Tenancy model: shared tables with row-level security for the shared tier, and a dedicated Neon database behind the tenant router for the enterprise tier (see Extras). Tools never know which tier they run on.
- Tenant-scoped names: KV keys, Durable Object names, queue messages, events and log fields all start with `org:<orgId>:`, built with the tenant helpers.

### Neon tables (3NF)

Every business table has `org_id`, with RLS **forced** (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`). The company is set per transaction with `set_config(..., $1, true)` through one helper. The connector role has no `BYPASSRLS`, and Hyperdrive query caching is off. Foreign keys are composite `(org_id, id)`, so a row can never reference another company's row.

| Table | Columns (besides `org_id`) | Notes |
| --- | --- | --- |
| `suppliers` | id, name, email, phone, lead_time_days, payment_terms, terms_text, notes | `terms_text` is the short supplier terms served as a resource |
| `products` | id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id, active | `UNIQUE (org_id, sku)` |
| `supplier_products` | supplier_id, product_id, supplier_sku, unit_price, min_order_qty | PK `(org_id, supplier_id, product_id)` |
| `stock_movements` | id, product_id, qty_delta, reason (`receipt`, `sale`, `adjustment`, `count`, `return`), po_line_id, idempotency_key, note, created_by, created_at | Append-only ledger; `UNIQUE (org_id, idempotency_key)` |
| `stock_levels` (view) | product_id, on_hand, below_reorder | `security_invoker`, so RLS applies. Stock on hand is derived, never stored |
| `purchase_orders` | id, po_number, supplier_id, status (`draft`, `submitted`, `approved`, `sent`, `partially_received`, `received`, `cancelled`), created_by, approved_by, approved_at, expected_date, notes | `UNIQUE (org_id, po_number)` |
| `purchase_order_lines` | po_id, line_no, product_id, qty_ordered, unit_price, qty_received | PK `(org_id, po_id, line_no)` |
| `company_settings` | adjustment_threshold, currency, timezone | Cached in tenant KV (core) |
| `company_playbook` | body, updated_by, updated_at | Per-company skill (Extra: Skills) |
| `imports`, `import_rows_failed` | id, kind (`price_list`, `stock_count`), status, totals; row_no, error | Extra: Queues |
| `events` | id, type, payload, created_at | Extra: Events; cursor for the fallback |
| `audit_log` | carried over from step 16 | Append-only, no truncate |

Migrations live in `db/migrations/` and run across every tenant database with `migrate-all`.

### Core tools

Hints: RO = `readOnlyHint`, D = `destructiveHint`, I = `idempotentHint`. Every tool validates input with a Zod 4 schema, returns structured content with a short text summary, paginates lists, and returns recoverable errors (for example "SKU `AB-12` not found; did you mean `AB-21`?").

| Tool | Min. role | Hints | Widget |
| --- | --- | --- | --- |
| `list_stock` (query?, low_only?, page) | staff | RO | Stock table |
| `get_product` (sku) | staff | RO | — |
| `list_suppliers` (query?, page) / `get_supplier` (name) | staff | RO | — |
| `suggest_reorders` (supplier?) | staff | RO | Reorder form (pre-filled) |
| `list_purchase_orders` (status?, supplier?, page) | staff | RO | Stock table (PO list mode) |
| `get_purchase_order` (po_number) | staff | RO | PO card |
| `get_inventory_dashboard` (period) | manager | RO | KPI dashboard |
| `create_purchase_order` (supplier, lines) → `draft` | staff | not D | PO card |
| `submit_purchase_order` (po_number) | staff | not D, I | PO card |
| `approve_purchase_order` (po_number) | manager | not D, I; **elicitation confirm** (commits spend) | PO card |
| `cancel_purchase_order` (po_number, reason) | manager | **D**; **elicitation confirm** | PO card |
| `receive_purchase_order` (po_number, lines, receipt_key) | staff | I (per `receipt_key`) | PO card |
| `record_stock_movement` (sku, qty_delta, reason, note?, key) | staff (manager above threshold) | I (per `key`) | — |
| `upsert_product` / `upsert_supplier` | manager | **D** (overwrites stored values), I | — |
| `archive_product` (sku) | manager | **D**; **elicitation confirm** | — |

Confirmations use the stateless `input_required` pattern, with a `requestState` sealed by HMAC and bound to the company, user, tool, arguments and expiry. Clients without elicitation get the plain two-call fallback.

### Widgets (MCP Apps, React)

| Widget | Shows | Opened by |
| --- | --- | --- |
| Stock table | SKU, name, on hand, reorder point, low-stock badge, paging; also lists POs | `list_stock`, `list_purchase_orders` |
| Reorder form | Suggested lines grouped by supplier, editable quantities, "Create draft PO" | `suggest_reorders` |
| PO card | Header, lines, status timeline, the actions the caller's role allows | `create_`, `get_`, `submit_`, `approve_`, `cancel_`, `receive_purchase_order` |
| KPI dashboard | Stock value, items below reorder point, open PO value, late deliveries, recent alerts | `get_inventory_dashboard` |

Tool descriptions say which intent each screen serves, so the model chooses from intent (for example "what's running low?" opens the stock table with `low_only`, and "how are we doing this month?" opens the dashboard).

### Other Core rows

- **Security:** SECURITY.md has the threat model; token audience checks; least-privilege scopes per role; confirmations as above. Supplier and PO notes are returned as fenced untrusted data, with an injection test on both.
- **Tenant isolation:** two sample companies on the shared tier plus the dedicated-database company, and a cross-tenant suite covering rows, KV keys, DO names, queue messages, events, the playbook and resources.
- **Proven and observable:** unit and integration tests in the Workers runtime, an eval set for tool and screen choice, and structured logs and traces through OpenTelemetry.
- **Production:** staging and production environments, CI/CD, and a release checklist with rollback.
- **A price:** a monthly price with the Cloudflare, Neon and Stripe costs behind it, here and in CLIENT.md.

## Extras chosen (7)

### 1. Background work: Queues

- **Need:** customers bring supplier price lists and stock counts as CSVs with hundreds to thousands of rows.
- **Why simpler isn't enough:** parsing in one tool call runs into Worker CPU and subrequest limits, and one bad row fails the whole file with no retry. With Queues, rows go in batches of about 100 per message, retries are per batch, upserts are idempotent (keyed by `org`, `import_id` and `row_no`, because delivery is at least once), repeated failures go to a dead-letter queue, and failed rows are reported.
- **Tools:** `start_import` (kind, csv) (staff for stock counts, manager for price lists, not RO) and `get_import_status` (import_id) (RO), which opens the import-progress widget. The consumer re-checks the user's current membership and role before each write.
- **Running cost:** about 3 queue operations per message, a few dozen messages per import. This is within the free plan and Workers Paid's included operations at SMB volume.

### 2. Know-how: Skills over MCP

- **Need:** each company has written reorder procedures (for example "split orders over $5k across two suppliers", "ask Ali before ordering from X").
- **Why simpler isn't enough:** numeric columns can't hold prose rules, and putting them in tool descriptions would show one company's rules to every company. The answer is a shared `weekly-reorder-review` skill (check low stock, propose orders, explain them) plus a per-company playbook, listed and served only to that company with `cacheScope: "private"`. Managers edit the playbook.
- **Fallback (clients without Skills):** a `get_reorder_playbook` tool (RO) returns the shared skill and the company playbook as text, and the descriptions of `suggest_reorders` and `create_purchase_order` tell the model to read it first.
- **Running cost:** none beyond Neon storage of a few KB per company.

### 3. Telling the client: Events

- **Need:** managers want `stock.low`, `po.approved` and `delivery.received` pushed when they happen, not only when someone asks.
- **Why simpler isn't enough:** the dashboard and `list_stock` answer only on demand.
- **Design:** events are emitted inside the same transaction as the change, through the events queue. Each carries the tenant envelope (`orgId`, `userId`, `requestId`), and subscriptions are scoped to the company.
- **Fallback (clients without Events):** `list_recent_events` (after?) (RO), kept from step 15 (it was planned here as `list_alerts`), returns recent events for the caller's company, and the KPI dashboard shows an alerts panel.
- **Running cost:** one small queue message per event, within the included allowance at SMB volume.

### 4. Enterprise tier: dedicated Neon database

- **Need:** a current customer contractually requires its own database.
- **Why simpler isn't enough:** RLS in shared tables keeps data apart logically, but the contract requires physical separation. The tenant router sends that company (tier `enterprise`) to its own Neon project through its own Hyperdrive config, under the same schema, RLS and migrations (`migrate-all`). Tools don't change.
- **Running cost:** one extra Neon project (usage-based compute that scales to zero, plus storage) and one Hyperdrive config. This cost goes into that customer's enterprise price. Get exact figures from [Neon plans](https://neon.com/docs/introduction/plans) when pricing.

### 5. Reference data and starter prompts: resources

- **Need:** staff ask about supplier terms and return rules, a few short pages per company.
- **Why simpler isn't enough:** a plain tool would work, but the terms are reference material the user or client attaches, not an action, which is what resources are for. Vector search is not needed at this size (see below).
- **Design:** a `supplier-terms://{supplier}` resource template and a `catalog://products` resource, both tenant-scoped and listed with `cacheScope: "private"`. One prompt: "weekly stock check".
- **Running cost:** none beyond normal Neon reads.

### 6. Self-serve plans and billing

- **Need:** Stockroom sells to many SMBs, who sign up and pay monthly on their own.
- **Why simpler isn't enough:** invoicing by hand doesn't scale to many companies, and usage limits must be checked on every call. This reuses step 20: per-company plans, the `CompanyUsage` Durable Object counting calls, and Stripe test-mode checkout outside the chat, with step 20's billing tests.
- **Running cost:** Stripe processing fees per charge (about 2.9% + 30¢ on US cards; check for your region) and one Durable Object request per tool call. Per-company limits come from this DO, which is why "Consistent per-user state" is not a separate extra.

### 7. Directory listing

- **Need:** customers should find Stockroom Inventory in Claude's and ChatGPT's directories.
- **Why simpler isn't enough:** self-serve discovery is Stockroom's chosen channel, and the directories accept apps only through a submission pack (DISTRIBUTION.md).
- **Running cost:** none; review effort only.

## Extras left out

- **Company SSO:** no current customer requires it, so it waits until one does.
- **Search by meaning (pgvector):** supplier documents are a few short pages per company, so resources cover them without embeddings.
- **Fast, slightly stale data (KV catalog cache):** catalogs are small and Neon over Hyperdrive is fast enough. Company settings still use the core tenant KV cache.
- **Consistent per-user state (Durable Objects) as an extra:** a PO draft is a `draft` row in Neon, and per-company limits come with billing's `CompanyUsage` object. The core still keeps the base `UserState` object from earlier steps (`org:<orgId>:user:<userId>`) for per-user rate limits, confirmation nonces and event subscriptions; it holds no business data.
- **Multi-step job with waiting (Workflows):** POs are approved in the chat with no reminders or waits, so there is no multi-step job with waiting.
- **Long-running work (Tasks):** the month-end stock valuation is one SQL query over the ledger that finishes in seconds.

## Base setup (done 2026-12-11)

The sales-assistant code from step 20 is removed. What's left is the base the inventory features are built on: sign-in, tenants and roles, the scope guard, confirmations, rate limits, the audit log, billing, the Events and Skills engines, the widget build and the test setup.

- **Roles:** owner, manager and staff (Better Auth organization plugin, custom access control, `creatorRole: "owner"`). Ranked staff < manager < owner in `src/tenant/context.ts`. Owner-only tools are members, settings and plan; the playbook needs a manager. No SSO plugin, because SSO is not one of the chosen extras.
- **Scopes:** `inventory:read`, `inventory:write` (no tools use it yet; the inventory tools come next) and `company:admin`.
- **Tools now:** whoami, list_my_companies, get_company_settings, update_company_settings, list_company_members, invite_member, remove_member, update_company_playbook, list_recent_events, get_my_plan and change_plan. Every one gets the company from the verified token and reads Neon through `forTenant` (row-level security per transaction).
- **Events catalog:** `stock.low`, `po.approved` and `delivery.received`, nothing emits them yet.
- **Widgets:** plan-usage only. Import progress returns with the CSV import.

### Resources (Cloudflare account `fd149a21…`)

| Resource | dev / staging | production |
| --- | --- | --- |
| Neon project `stockroom-inventory` (`rough-poetry-50311079`) | branches `dev`, `staging` | branch `main` |
| D1 (sign-in) | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Hyperdrive (caching off) | `85efb224…` | `10045a30…` |
| KV `TENANT_KV` | `7a9a861d…` | `1809caa0…` |
| Queues | `learn-mcp-step-21-staging-{imports,events}` + `-dlq` | `learn-mcp-step-21-{imports,events}` + `-dlq` |

Neon migrations 0001 to 0006 are applied to all three branches, with the connector role `stockroom_app` and row-level security forced on all eight company tables. D1 migrations 0001 to 0004 are applied to both remote D1s. The imports and events queues and their dead-letter queues were created on 2026-12-11 (see "Production readiness" below).

### Tests

320 tests pass, including a new cross-tenant suite (`tests/tenancy/cross-tenant.test.ts`). It plants one company's settings, playbook, events and audit rows and checks the other company can't see them through tools, skills, events/poll, KV or row-level security.

## Inventory core (done 2026-12-11)

- **Schema:** migration `0007_inventory.sql` adds suppliers, products, supplier_products, purchase_orders, purchase_order_lines and the append-only stock_movements ledger. It also adds a `stock_levels` view with `security_invoker`, so row-level security applies through it. Every foreign key is composite `(org_id, id)`, and no table grants DELETE: products and suppliers are archived and orders are cancelled. It's applied to the dev branch; staging and main still need `npm run db:migrate:staging` / `:production`.
- **Sample companies:** `scripts/lib/samples.ts` holds Harbor Foods (PKR, food distributor) and Northwind Hardware (USD, hardware shop). Both have a PO-1001 on purpose. Run `npm run db:seed -- <org-id> harbor|northwind`; running it again adds nothing. The tests seed throwaway companies from the same data.
- **Tools (16):**
  - Read: `list_stock`, `get_product`, `list_suppliers`, `get_supplier`, `list_purchase_orders`, `get_purchase_order`, `suggest_reorders`.
  - Write: `record_stock_movement`, `create_purchase_order`, `submit_purchase_order`, `approve_purchase_order`, `cancel_purchase_order`, `receive_purchase_order`, `upsert_product`, `upsert_supplier`, `archive_product`.
  - Reads need `inventory:read` and writes need `inventory:write`. The role is checked inside each tool.
  - Approve, cancel and archive need a manager and ask the user to confirm (APPROVE, CANCEL, ARCHIVE). Approval says when the approver created the order.
  - An adjustment above the company's threshold needs a manager. With no settings yet, every adjustment needs one.
  - Movements are idempotent per key, and receipts per `receipt_key`.
- **Events wired:** `stock.low` when a movement takes stock to the reorder point (once per product per day), `po.approved` on approval, and `delivery.received` on each receipt.
- **Decisions:**
  - `suggest_reorders` counts drafts as on order, so it never suggests a product that is already in a draft. `list_stock`'s on_order counts only submitted and approved orders.
  - The upserts are marked destructive because they overwrite stored values.
- **Not built yet (at the time):** the dashboard and the four widgets are now done (next section). The resources and prompts extra is still to do.
- **Search by meaning (pgvector):** not built, because it isn't one of the chosen extras (see "Extras left out"). Supplier terms come from `get_supplier`, which answers from the stored `terms_text` only and says when it has nothing.
- **Tests:**
  - `tests/inventory.test.ts` covers the reads, the PO life cycle, the ledger and the catalog by role.
  - `tests/tenancy/cross-tenant-inventory.test.ts` covers isolation through lists, look-ups by name and number, writes aimed at the other company, connector SQL and composite foreign keys.
  - `tests/rls.test.ts` now checks all 14 company tables, composite foreign keys and the `security_invoker` view.
  - Total: 380 tests pass.

## Screens (done 2026-12-11)

- **Four widgets** in `widgets/` (React, bundled into self-contained `ui://stockroom/*.html` resources):
  - `stock-table`: products or purchase orders. Its All/Low switch and Load more call the same tool again with the model's arguments.
  - `reorder-form`: one "Create draft PO" per supplier, with editable quantities. It calls `create_purchase_order` once, guarded against double clicks, and doesn't retry blindly when the host never answered.
  - `po-card`: a timeline and lines, with buttons only for the server's `actions`.
    - Submit and Record delivery call the tool directly.
    - Approve… and Cancel… put a fixed sentence in the chat, so the user confirms there.
  - `inventory-dashboard`: six KPIs, the lowest stock, late deliveries and recent alerts. It has a 7/30/90-day switch.
- **New tool:** `get_inventory_dashboard` (manager or owner, read-only). Late deliveries are due by `expected_date`, or by approval date plus the supplier's lead time.
- **New field:** `get_purchase_order` and the PO actions now return `actions`, meaning what the caller may do now by status and role, so the card never offers a button the server would refuse.
- **Choosing the screen from intent:**
  - Each linked tool's description starts with the screen it shows, then says "Pick it for …" (the intents) and "Not for … (use X)".
  - The widget descriptions in `src/widgets/resources.ts` say the same.
  - `get_product` and `get_supplier` show no widget: one product's or supplier's details read better as text.
- **Safety:**
  - Widgets put only fixed words plus a SKU or PO number (checked against a format) into the chat, never stored names (`widgets/shared/ask.ts`).
  - Stored text (names, notes, alert summaries) is rendered as text.
  - The dashboard's stored fields are in `UNTRUSTED_FIELDS`.
- **Eval set:** `evals/screen-choice.json` has 20 intents, each with the tool and widget it should open (pass mark 18). It hasn't been run yet: it needs a deployed staging server and a new `.env.evals` (the step-20 setup script was removed with the sales code).
- **Tests:**
  - Widget tests for all four screens.
  - `tests/widgets.test.ts` checks the tool-to-screen map.
  - `tests/inventory.test.ts` checks `actions` per role and the dashboard (staff refused, totals match the database).
  - The contract snapshot was updated.
  - Total: 408 tests pass.

## Extras (done 2026-12-11)

All seven extras are built, each scoped to the caller's company from the verified token, with tests.

1. **Queues (CSV imports).**
   - Files: migration `db/migrations/0008_imports.sql` (`imports`, `import_batches`, `import_row_errors`, RLS forced), `src/import/` (plan, message, send, consumer), `src/tools/imports.ts`, the `import-progress` widget.
   - `start_import` asks for confirmation (word `IMPORT`) and meters imported rows against the plan. Rows go 100 per message. Each batch is written once (an `import_batches` row in the same transaction), and each row runs in a savepoint, so a bad row fails alone with a clear reason.
   - Before each message the consumer re-checks the user's current membership and role, and the company's plan. A removal, demotion or downgrade stops the import with a reason. The last retry records the rows as failed before the dead-letter queue.
   - Change from the design: **price-list imports need a manager**, like `upsert_supplier`. Stock counts stay staff, but counts beyond the adjustment threshold fail per row for staff.
   - Tests: `tests/imports.test.ts` (13).
2. **Skills over MCP.** Shared skill `skills/weekly-reorder-review/` (with a proposal template) beside each company's playbook, and the `get_reorder_playbook` fallback tool. Tests: `tests/skills.test.ts`, including a check that the skill names only real tools.
3. **Events.** No new code was needed: `stock.low`, `po.approved` and `delivery.received` were already recorded in the transaction and fanned out by the events queue, and the fallback already existed as `list_recent_events`. Tests: `tests/inventory-events.test.ts` (3) runs through the real local queue and checks only the right company's webhook gets each event.
4. **Enterprise dedicated database.**
   - Harbor Foods' own Neon project `stockroom-inventory-harbor` (`ancient-grass-51334733`, branches `dev`, `staging`, `main`), migrations 0001 to 0008 on all three, connector role `stockroom_app`.
   - Hyperdrive (caching off): staging `learn-mcp-step-21-staging-tenant-harbor` (`920148e1…`), production `learn-mcp-step-21-tenant-harbor` (`01e73fcb…`), binding `TENANT_DB_HARBOR`.
   - Tests: `tests/enterprise.test.ts` (7): rows land only in Harbor's database, the PO flow, imports and resources route there, no fallback to the shared database, the same migrations and forced RLS in both.
5. **Resources and a starter prompt.** `supplier-terms://{supplier}` and `catalog://products` (`src/resources/inventory.ts`, `cacheScope: "private"`, the same "not found" for another company's supplier), and the `weekly_stock_check` prompt. Tests: `tests/resources.test.ts` (6).
6. **Plans and billing.** Step 20's billing, with Inventory limits: calls, imported rows and members per plan (BILLING.md). Tests: the billing suites plus the import metering tests.
7. **Directory listing.** DISTRIBUTION.md rewritten for Stockroom Inventory (31 tools: 16 read-only, 15 writes; 2 resources; 1 prompt) and a `db:seed:production` script for the reviewer's company.


## Production readiness (done 2026-12-11)

- **Security:** SECURITY.md version 3, the threat model for Inventory: 14 risks, each with its control and the test that proves it. Two tests were added in that review (injected supplier and PO notes; an import whose starter is removed mid-run).
- **Tests:** 454 unit, widget and integration tests in 39 files, all passing (`npm test`, about 10 minutes, against both `dev` branches).
- **Logs and traces:** one structured `tool call` line and one `audit_log` row per call, redacted logs, and spans for tools, transactions, queries and queue sends and consumes (OBSERVABILITY.md). Sampling is 100% while traffic is small.
- **Environments** (ENVIRONMENTS.md), both deployed and passing `npm run smoke:<env>`:
  - staging: `https://learn-mcp-step-21-staging.osaidfarooqui99.workers.dev/mcp`
  - production: `https://learn-mcp-step-21.osaidfarooqui99.workers.dev/mcp`
  - Each has its own random `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`, step 20's Stripe **test** key, and its own test-mode Stripe webhook endpoint (created 2026-12-12: staging `we_1Ulhj9BW…`, production `we_1UlhjJBW…`) whose signing secret is its `STRIPE_WEBHOOK_SECRET`. Both refuse an unsigned event (400). The Pro and Team prices were already in Stripe from step 20; a customer portal configuration was added.
  - Migrations 0001 to 0008 were already on the shared `staging` and `main` branches and on all of Harbor's (an earlier note here said otherwise); D1 was up to date. The eight queues were created.
- **CI/CD:** `.github/workflows/step-21-ci-cd.yml` (tests on a throwaway Postgres → staging deploy → release gate with the cross-tenant suite and the 25 evals → production canary and promote, each after your approval). It needs the GitHub environments, secrets and variables in CI-CD.md before it can deploy.
- **Release:** RELEASE.md and TEST-PLAN.md rewritten for Inventory. The whole TEST-PLAN.md passed on staging on 2026-12-12 in claude.ai, Claude Desktop and ChatGPT (55 of 55 checks). The rollback has not been practised on step 21 yet (it needs a second version).

## Evaluation results

The eval set is `evals/tool-choice.json`: 25 realistic prompts, 16 from a stockroom worker (staff) and 9 from a manager, each with the expected tool and screen. Pass mark 22 of 25 (`evals/baseline.json`).

- **Eval company on staging:** "Stockroom Eval" (`szkQjRymwRg1u6TUHnO6KV0yZHQr8ERu`) with the Northwind sample, and an owner, a manager and a staff account in the git-ignored `.env.evals` (`npm run evals:setup`). `npm run evals:reset` puts the sample back between runs.
- **Eval company on production** (for the TEST-PLAN.md run and the screenshots): "Stockroom Eval" (`cfpBKCxrlop6Z7o6h5zJMBflssa1WrAM`) with the Northwind sample, owner, manager and staff accounts in the git-ignored `.env.evals.production` (made 2026-12-12). There is no reset script for production: after the run, cancel the test orders by hand.
- **Manual run:** follow `evals/MANUAL-RUN.md` in each client, then copy its totals here.
- **Automated run:** `npm run evals` through the Claude API. Not run yet: there is no Anthropic API key on this machine.

| Client | Date | Model | Staff (16) | Manager (9) | Total (25) | Screens that didn't render | Pass (≥ 22)? |
|---|---|---|---|---|---|---|---|
| claude.ai | | | | | | | |
| Claude Desktop | | | | | | | |
| ChatGPT | | | | | | | |
| Claude API (`npm run evals`) | | | | | | n/a | |

**Misses and fixes** (one line each: case, client, what the model did, and the fix: a description, the server, or "client limitation"):

-

## Architecture diagram

```mermaid
flowchart LR
  subgraph Clients["MCP clients (the model picks tools and screens from intent)"]
    CL["claude.ai / Claude Desktop"]
    GPT["ChatGPT (Plugins)"]
  end
  Browser["User's browser<br/>sign-in, consent, plans pages"]
  Stripe["Stripe (test mode)<br/>Checkout, portal, webhooks"]

  subgraph Worker["Cloudflare Worker learn-mcp-step-21 (one per environment)"]
    MCP["/mcp<br/>createMcpHandler, stateless"]
    Guards["Token + audience check → tenant (company, role, tier from D1)<br/>→ scope → per-user limits → plan check"]
    Tools["31 tools · 6 ui:// widgets · 2 resources<br/>1 prompt · skills · events/*"]
    Confirm["Typed confirmations<br/>(sealed requestState / two-call fallback)"]
    Auth["/api/auth/*, /.well-known/*<br/>Better Auth OAuth 2.1, CIMD, DCR"]
    Hook["/stripe/webhook"]
    QC["queue(): imports consumer,<br/>events consumer"]
    Cron["scheduled(): event prune"]
  end

  subgraph Data["Stores"]
    D1[("D1 auth<br/>users, members, roles, tenants")]
    KV[("KV<br/>settings & playbook cache, org: keys")]
    DO[("Durable Objects<br/>UserState per company+user,<br/>CompanyUsage per company")]
    Router{"Tenant router<br/>forTenant()"}
    Shared[("Neon stockroom-inventory<br/>shared tables, RLS forced")]
    Harbor[("Neon stockroom-inventory-harbor<br/>Harbor Foods only")]
    Q[["Queues: imports, events<br/>+ dead-letter queues"]]
  end

  Webhooks["Subscribers' webhooks (https)"]

  CL & GPT -->|Bearer token| MCP --> Guards --> Tools
  Tools --> Confirm
  CL & GPT -.->|OAuth sign-in| Browser --> Auth --> D1
  Guards --> D1 & DO
  Tools --> KV
  Tools --> Router
  Router -->|shared tier, via Hyperdrive| Shared
  Router -->|enterprise tier, via its own Hyperdrive| Harbor
  Tools -->|start_import, events| Q --> QC --> Router
  QC -->|signed deliveries| Webhooks
  Tools -->|change_plan link| Stripe
  Browser -.->|pays on Stripe's page| Stripe
  Stripe -->|signed events| Hook --> Shared
  Hook --> DO
  Cron --> Shared
```

Every arrow into Neon carries the company from the verified token, set per transaction for row-level security, and every queue message carries the tenant envelope (company, user, request ID), re-checked before it acts.

## Setup steps for a new client

For a small business on the shared tier (most clients). Allow about four hours over the first week; this is what the $400 setup fee in CLIENT.md pays for.

1. **Connect.** The owner adds the connector in Claude (Settings → Connectors → Add custom connector) or ChatGPT (Settings → Apps & Connectors → developer mode → Create) with the production URL `https://learn-mcp-step-21.osaidfarooqui99.workers.dev/mcp`, and signs up on the server's own page. Sign-up creates the company with them as **owner**, on the shared tier and the Free plan.
2. **Name the company.** It starts as "<name>'s company". There is no rename tool yet, so the operator renames it in D1: `npx wrangler d1 execute learn-mcp-step-21-auth --env production --remote --command "update organization set name = '<Business name>' where id = '<orgId>'"` (the owner gets the orgId from `whoami`).
3. **Settings.** The owner asks: "Set our currency to USD, time zone America/Chicago, and adjustment limit to 10" (`update_company_settings`, typed UPDATE).
4. **Plan.** "Upgrade us to Pro" (`change_plan`) opens Stripe's page; the plan applies when Stripe's webhook arrives. Needed before any import.
5. **People.** "Invite sara@… as a manager" and "Invite ali@… as staff" (`invite_member`; a manager invite asks for the email to be typed). Each person opens their invitation link, signs up with that email, and connects their own Claude or ChatGPT.
6. **Suppliers.** "Add supplier Atlas Fasteners, orders@…, Net 30, 5-day lead time", pasting their written terms (`upsert_supplier`).
7. **Products.** Each product with its SKU, unit, cost, reorder point and quantity, and preferred supplier and price (`upsert_product`; the model can work through a pasted list, one call per product).
8. **Prices from a supplier's list.** A manager loads the supplier's price list as CSV: `supplier,sku,unit_price,min_order_qty,supplier_sku` (`start_import`, kind `price_list`, typed IMPORT). `get_import_status` lists rows that failed and why.
9. **Opening stock.** Staff load a full count as CSV: `sku,counted,note` (`start_import`, kind `stock_count`). Counts beyond the adjustment limit need a manager to import them.
10. **Reorder rules.** A manager writes the company's rules: "Add reorder rules: split orders over $500 across two suppliers; Ali approves anything from Summit Tools" (`update_company_playbook`, typed REPLACE). They are served only to this company, as the company-playbook skill.
11. **Check.** Run the five acceptance tests in CLIENT.md with them, and a quick "What's running low?" from each person's own client.

**Enterprise client (a database of its own).** Done by the operator before step 1's company is used, as for Harbor Foods (TENANCY.md):

1. Create a Neon project for the client, with `dev`, `staging` and `main` branches; reset each owner password and keep the URLs only in the env files.
2. Add its owner URLs as `TENANT_DB_<NAME>_MIGRATION_URL` to `.env`, `.env.staging` and `.env.production`, then `npm run db:migrate:all`, `:staging` and `:production`, and `npm run db:connector-login` on each branch (the connector role's password goes only into Hyperdrive).
3. Create a Hyperdrive config per environment with caching **off**, add the `TENANT_DB_<NAME>` binding to each `env` block in `wrangler.jsonc`, add the name to `DEDICATED_DATABASES` in `src/tenant/router.ts`, and run `npm run typecheck`.
4. Deploy staging, test, deploy production.
5. Move the company: `npm run tenant:set-tier:production -- <orgId> enterprise TENANT_DB_<NAME> --remote`. Then seed or import its data (it starts empty in its own database).

## Known limits and fallbacks

**Fallbacks for clients that don't support a feature yet**

| Feature | If the client doesn't support it | Fallback |
|---|---|---|
| MCP Apps widgets | No screen renders | Every tool also returns a short text answer and structured content with the same data |
| Elicitation (form confirmations) | No form appears | The two-call fallback: "Not done yet" with a confirmation token, then the user types the word. The server can't tell who typed it, so the answer tells the model never to type it for the user |
| URL elicitation (`change_plan`) | No "open this page" prompt | The Stripe link is returned in the answer for the user to open |
| Skills over MCP | The weekly-reorder-review and company-playbook skills aren't listed | `get_reorder_playbook` returns both as text, and `suggest_reorders` and `create_purchase_order` tell the model to read it first |
| Events extension | No pushed alerts | `list_recent_events` (cursor `after`) and the dashboard's recent-alerts panel; webhooks for systems outside the chat |
| Resources and prompts | Not shown in the client's UI | `get_supplier` returns the same terms; `list_stock` covers the catalog; the weekly review starts from the user's own words |

**Product limits (known, accepted for now)**

- **No product-catalog import.** CSV imports cover supplier price lists and stock counts only; products and suppliers must exist first, added with `upsert_product` and `upsert_supplier`. A catalog import is the first thing to add if setup takes too long.
- **No company rename tool.** The operator renames a new company in D1 (setup step 2).
- **One location per company**, no barcodes, no till or point-of-sale link: sales are recorded by hand (`record_stock_movement`) or as counts.
- **Approved orders aren't sent to suppliers.** The manager sends the approved PO themselves.
- **Imports:** at most 5,000 rows and 300,000 characters per file; the Free plan includes no imported rows.
- **Free plan:** 300 tool calls a month and 3 people, which a busy shop outgrows in days. That is deliberate.
- **A manager may approve an order they created** (a small company may have one manager); the confirmation says so and the audit log records it.
- **Price changes by `upsert_product` and `upsert_supplier` aren't confirmed by typing a word** (manager only, and audited); a price-list import is.
- **No single sign-on or second factor.** SSO wasn't a chosen extra; `@better-auth/sso` and `twoFactor` are the plan if an enterprise client asks.

**Operational limits**

- **Billing on the deployed servers is wired but not yet tried end to end:** a test checkout (TEST-PLAN.md B31, Stripe's test card) should move the eval company to Pro.
- **The CI/CD pipeline** needs its GitHub environments and secrets (CI-CD.md) before it can deploy, and a rollback hasn't been practised on step 21 yet.
- **Neon cold starts:** the first call after five idle minutes waits a moment while the database wakes. Hyperdrive caching stays off on purpose, because cached reads could cross companies.
- **Logs and traces are sampled at 100%** while traffic is small; lower the sampling before real traffic.
- **The evals haven't been run yet** (Evaluation results above).

## Three-minute demo script

On staging, with the eval company (Northwind Hardware sample) reset first (`npm run evals:reset`). Two Claude windows side by side: left signed in as **staff** (Sam), right as the **manager** (Maya). Rehearse once; the times are targets.

| Time | Who | Say or type | What the audience sees | The point |
|---|---|---|---|---|
| 0:00 | — | "Northwind is a hardware shop. Its stock lives in a spreadsheet, and they find out they're out of drill bits when a customer asks. Stockroom puts the stockroom inside Claude." | — | The problem |
| 0:15 | Staff | *What's running low?* | The **stock table**, low items first: the drill bit set marked LOW | No menus: the model picked the screen from the question |
| 0:35 | Staff | *What should we reorder this week?* | The **reorder form**, grouped by supplier, quantities rounded up to each product's reorder quantity | It follows the company's own rules (the playbook skill) |
| 0:55 | Staff | Click **Create draft PO** for Summit Tools, then *Send it for approval.* | The **PO card**: draft, then submitted | The widget calls the same tool, with the same checks |
| 1:15 | Staff | *Approve it.* | Refused: only a manager or the owner can approve | Roles are enforced by the server, not the prompt |
| 1:30 | Manager | *Which orders are waiting for my approval?* then *Approve PO-1003.* | The PO list, then a form asking to **type APPROVE**; the card turns approved | Spending money always needs a person to confirm |
| 1:55 | Staff | *The rest of PO-1001 just came in: 48 LED bulbs, delivery note DN-5531.* | The PO card turns received; LED stock goes up by 48 | Part deliveries handled, and a double click can't receive twice |
| 2:15 | Manager | *How are we doing this week?* | The **KPI dashboard**: stock value, items low, open orders, late deliveries, recent alerts | The manager's view, which staff can't open |
| 2:35 | Manager | *Show me Harbor Foods' stock.* | Only Northwind's own data; the model explains it can only see this company | Each company is walled off in the database itself, and a tested promise |
| 2:50 | — | "Pro is $29 a month, set up in a week. Questions?" | — | The price (CLIENT.md) |

If something fails live, say so, switch to the backup screenshots, and move on: never improvise a fix during a demo. Record the demo for the submission (the demo video link goes in "Still to add" until it exists).

## Monthly price with reasoning

Full working in [CLIENT.md](CLIENT.md), section 3, and [BILLING.md](BILLING.md).

- **Pro $29 and Team $99 a month** (the plans already in `src/billing/plans.ts`), a **free** plan for trying it, an **Enterprise** contract at **$249** with a dedicated database, and a one-off **$400 setup** (about four hours: data mapping, first imports, the playbook, training).
- **The rule:** one company using its whole plan must never cost more than it pays. Neon compute is the only cost that grows with use (each burst wakes the database for at least 5 minutes; busy all month is about $19 at 0.25 CU, at most about $77 at the 1 CU cap). Worst-case margins after Stripe's fee: Pro about $9, Team about $19, Enterprise about $87; typical use is far below the worst case.
- **Fixed cost:** Workers Paid, $5 a month for the whole service, covered by one Pro customer.

## Which service I'd sell first

I would sell the **weekly reorder, done for you**, not the software. The customer is a small hardware or food distributor with one to five staff, where the owner still does the ordering at night from a spreadsheet. Every Monday by 10 am, Stockroom's AI workers check their stock against their own reorder rules, draft the purchase orders per supplier, and a named person on our side reviews them; the owner only approves in Claude or ChatGPT, and we receive deliveries and reconcile the monthly count the same way. They compare this with the hours they or a buyer spend today, not with a $29 app, so I would price it per result: about **$50 per weekly reorder pack** (roughly $200 a month), starting with a one-month pilot at a fixed price and one agreed measure, such as "no stock-outs of the top 50 items and orders drafted by Monday 10 am". The Stockroom Inventory server is the platform the service runs on, and stays for sale on its own to shops that want to do the work themselves.

## Still to add

- GitHub environments, secrets and variables for the CI/CD pipeline (CI-CD.md)
- Evaluation results above (25 prompts, three clients)
- Production run of TEST-PLAN.md (staging passed 2026-12-12) and the `claude.png` / `chatgpt.png` screenshots
- Demo video link (the script is above)
- CLIENT.md: the interview, demo feedback and acceptance results with a real client (the proposal and price are drafted)
- Rewrite the "Which service I'd sell first" paragraph in your own words (a draft is above)
- Project defence link
