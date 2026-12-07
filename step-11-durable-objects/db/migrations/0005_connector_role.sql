-- 0005: two database roles, each with one job (least privilege).
--
--   neondb_owner   the owner role. Runs these migrations: creates and changes
--                  tables. Never used by the Worker.
--   stockroom_app  the connector role. The only role the Worker connects as
--                  (through Hyperdrive). It can read and write business rows,
--                  and nothing else: no schema changes, no TRUNCATE, no
--                  BYPASSRLS, so row-level security (migration 0006) applies.
--
-- Why a role made in SQL: roles created in the Neon console or with
-- `neonctl roles create` join neon_superuser, which has BYPASSRLS. A role
-- created with CREATE ROLE gets none of that, only what is granted here.
--
-- The role is created NOLOGIN, with no password: a password must never sit in
-- a committed file. `npm run db:connector-login` gives it a random password and
-- turns on LOGIN, separately on each Neon branch.

-- A new role is already NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION
-- and NOBYPASSRLS. Those can't be written out here: on Neon the owner isn't a
-- real superuser, and Postgres refuses to let it set those attributes at all,
-- even to "no". test/rls.test.ts checks them instead. NOINHERIT: if someone
-- later grants this role membership in another, it gains nothing automatically.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
    create role stockroom_app nologin noinherit;
  end if;
end
$$;

-- Nobody but the owner creates objects in these schemas.
revoke create on schema public  from public;
revoke create on schema staging from public;
grant usage on schema public, staging to stockroom_app;

-- Business tables: read and write rows. Not TRUNCATE, REFERENCES or TRIGGER.
grant select, insert, update, delete
  on public.categories, public.customers, public.products, public.orders, public.order_items
  to stockroom_app;

-- The step 5 design tables: read only (describe_schema and compare_designs read them).
grant select
  on staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
  to stockroom_app;

-- The migration ledger is the owner's business only.
revoke all on public.schema_migrations from stockroom_app;

-- TRUNCATE empties a whole table and row-level security does not apply to it,
-- so neither role may use it. The owner holds every right on its own tables
-- by default; revoking from current_user (the owner running this migration)
-- takes this one away. A table is emptied with DELETE, which RLS does filter.
revoke truncate
  on public.categories, public.customers, public.products, public.orders, public.order_items,
     staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
  from public, stockroom_app, current_user;
