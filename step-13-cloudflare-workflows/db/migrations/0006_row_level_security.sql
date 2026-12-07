-- 0006: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- Every query the Worker runs already says "where org_id = $1". Row-level
-- security (RLS) is the second guard behind that filter: Postgres itself
-- adds the company condition to every query and every write the connector
-- role makes, so one missing WHERE clause can't show one company another's rows.
--
-- How the company gets here: forTenant (src/db/tenant.ts) starts each tool
-- call's transaction with
--     select set_config('app.tenant_id', <company from the verified token>, true)
-- and the policies below compare every row's org_id with that setting.
--
-- ENABLE turns the policies on. FORCE makes them apply to the table's owner
-- too; without it the owner would skip them silently. (On Neon the owner role
-- also has BYPASSRLS, which beats FORCE, which is exactly why the Worker never
-- connects as the owner. FORCE still protects against any other owner role.)
--
-- USING decides which existing rows a query can see, update or delete.
-- WITH CHECK decides which rows it may write: an INSERT, or the new version
-- of a row in an UPDATE. Both are written out, so nobody has to remember that
-- Postgres would copy USING into WITH CHECK if it were left out.
--
-- It fails closed. current_setting('app.tenant_id', true) is NULL when no
-- company was set in this session, and '' (empty) on a pooled connection
-- where an earlier transaction set it and ended. org_id = NULL is never true,
-- and no row has org_id = '' (every table's CHECK forbids it), so a query
-- with no company sees no rows and can write none.
--
-- The policies are for stockroom_app only. Any other role (except the owner,
-- which bypasses them) matches no policy, and with RLS on, no policy means
-- no rows at all.

-- Business tables: the connector reads and writes them, one company at a time.

alter table public.categories  enable row level security;
alter table public.categories  force  row level security;
create policy tenant_isolation on public.categories for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.customers   enable row level security;
alter table public.customers   force  row level security;
create policy tenant_isolation on public.customers for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.products    enable row level security;
alter table public.products    force  row level security;
create policy tenant_isolation on public.products for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.orders      enable row level security;
alter table public.orders      force  row level security;
create policy tenant_isolation on public.orders for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.order_items enable row level security;
alter table public.order_items force  row level security;
create policy tenant_isolation on public.order_items for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The step 5 design tables: the connector may only read them (migration 0005
-- grants SELECT only), so their policies cover SELECT only.

alter table staging.flat_sales      enable row level security;
alter table staging.flat_sales      force  row level security;
create policy tenant_isolation on staging.flat_sales for select to stockroom_app
  using (org_id = current_setting('app.tenant_id', true));

alter table staging.sales_1nf       enable row level security;
alter table staging.sales_1nf       force  row level security;
create policy tenant_isolation on staging.sales_1nf for select to stockroom_app
  using (org_id = current_setting('app.tenant_id', true));

alter table staging.orders_2nf      enable row level security;
alter table staging.orders_2nf      force  row level security;
create policy tenant_isolation on staging.orders_2nf for select to stockroom_app
  using (org_id = current_setting('app.tenant_id', true));

alter table staging.products_2nf    enable row level security;
alter table staging.products_2nf    force  row level security;
create policy tenant_isolation on staging.products_2nf for select to stockroom_app
  using (org_id = current_setting('app.tenant_id', true));

alter table staging.order_lines_2nf enable row level security;
alter table staging.order_lines_2nf force  row level security;
create policy tenant_isolation on staging.order_lines_2nf for select to stockroom_app
  using (org_id = current_setting('app.tenant_id', true));

-- What row-level security doesn't cover (book lesson 19.10), closed here and
-- checked by test/rls.test.ts:
--
-- * SECURITY DEFINER functions run as their owner, and the owner bypasses
--   RLS. There are none today. Normally every new function can be called by
--   everyone (PUBLIC); this takes that away for every function the owner
--   (the role running migrations) creates from now on, so a new one is out
--   of the connector's reach unless someone grants it on purpose.
--   It has to be the global default: a per-schema default (IN SCHEMA ...) can
--   only add rights, never take away one the global default gives.
alter default privileges revoke execute on functions from public;
--
-- * Views run with their owner's rights unless created WITH
--   (security_invoker = true), and materialized views ignore RLS entirely.
--   There are none, and the connector gets no rights on tables or views
--   created later (no ALTER DEFAULT PRIVILEGES grants it any).
--
-- * TRUNCATE ignores RLS. Migration 0005 revoked it from both roles.
