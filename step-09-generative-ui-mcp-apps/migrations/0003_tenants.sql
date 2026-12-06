-- The tenants catalog: which isolation tier holds each company's business data
-- (TENANCY.md, section 3), and for an enterprise company, the Hyperdrive
-- binding of its own Neon database.
--
-- It lives in this auth database, beside organization and member, because
-- /mcp reads it in the SAME query as the membership check: routing costs no
-- extra round trip, and an enterprise company never depends on the shared Neon
-- database being up. It holds routing metadata only, never business data.
--
-- Not written by the model or any tool. A company is added as "shared" when it
-- is created (src/auth/auth.ts), and moved to "enterprise" only by an operator
-- with npm run tenant:set-tier.
--
-- Apply with: npx wrangler d1 migrations apply learn-mcp-step-09-auth --local (then --remote)

create table "tenants" (
  "org_id"     text not null primary key references "organization" ("id") on delete cascade,
  "tier"       text not null check ("tier" in ('shared', 'enterprise')),
  -- The Hyperdrive binding (in wrangler.jsonc) for an enterprise company's own
  -- database. Shared companies have none: they always use HYPERDRIVE.
  "db_binding" text,
  "created_at" integer not null default (unixepoch() * 1000),
  "updated_at" integer not null default (unixepoch() * 1000),
  -- A shared company never names a database, and an enterprise one always
  -- names a dedicated binding, so no row can be half-routed. The "is not null"
  -- matters: NULL glob '...' is NULL, and a CHECK that comes out NULL passes,
  -- so without it an enterprise row with no database would be accepted.
  check (
    ("tier" = 'shared' and "db_binding" is null) or
    ("tier" = 'enterprise' and "db_binding" is not null and "db_binding" glob 'TENANT_DB_[A-Z0-9]*')
  )
);

-- Every company that already exists started on the shared tables, so record
-- that explicitly. After this, a company with no row is refused, never assumed
-- to be shared.
insert into "tenants" ("org_id", "tier") select "id", 'shared' from "organization";
