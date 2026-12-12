-- 0001: Stockroom Inventory's two database roles, each with one job (least
-- privilege), and the defaults every later migration relies on.
--
--   neondb_owner   the owner role. Runs these migrations: creates and changes
--                  tables. Never used by the Worker.
--   stockroom_app  the connector role. The only role the Worker connects as
--                  (through Hyperdrive). It can read and write business rows
--                  it is granted, and nothing else: no schema changes, no
--                  TRUNCATE, no BYPASSRLS, so row-level security applies.
--
-- Why a role made in SQL: roles created in the Neon console or with
-- `neonctl roles create` join neon_superuser, which has BYPASSRLS. A role
-- created with CREATE ROLE gets none of that, only what is granted here.
--
-- The role is created NOLOGIN, with no password: a password must never sit in
-- a committed file. `npm run db:connector-login` gives it a random password and
-- turns on LOGIN, separately on each Neon branch.
--
-- Every business table that follows has, in its own migration:
--   * org_id text not null, never '' (every key starts with it);
--   * row-level security ENABLEd and FORCEd, with one policy for
--     stockroom_app: USING and WITH CHECK org_id = current_setting('app.tenant_id', true).
--     forTenant (src/db/tenant.ts) sets app.tenant_id per transaction with
--     set_config(..., true) from the verified company, and the policy fails
--     closed (NULL or '' matches no row);
--   * only the grants it needs, and TRUNCATE revoked (RLS doesn't apply to it).

-- A new role is already NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION
-- and NOBYPASSRLS. Those can't be written out here: on Neon the owner isn't a
-- real superuser, and Postgres refuses to let it set those attributes at all,
-- even to "no". tests/rls.test.ts checks them instead. NOINHERIT: if someone
-- later grants this role membership in another, it gains nothing automatically.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
    create role stockroom_app nologin noinherit;
  end if;
end
$$;

-- Nobody but the owner creates objects in the public schema.
revoke create on schema public from public;
grant usage on schema public to stockroom_app;

-- The migration ledger is the owner's business only.
revoke all on public.schema_migrations from stockroom_app;

-- What row-level security doesn't cover (book lesson 19.10), closed here and
-- checked by tests/rls.test.ts:
--
-- * SECURITY DEFINER functions run as their owner, and the owner bypasses
--   RLS. Normally every new function can be called by everyone (PUBLIC); this
--   takes that away for every function the owner creates from now on, so a
--   new one is out of the connector's reach unless someone grants it on purpose.
alter default privileges revoke execute on functions from public;
--
-- * Views run with their owner's rights unless created WITH
--   (security_invoker = true), and materialized views ignore RLS entirely.
--   The connector gets no rights on tables or views created later (no ALTER
--   DEFAULT PRIVILEGES grants it any): each migration grants what it needs.
