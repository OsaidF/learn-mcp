-- 0007: each company's own settings (book lesson 19.11).
--
-- Rules are data, not code: one row per company, read inside that company's
-- own transaction like any other business row, so the same code serves every
-- company and the differences live here.
--
-- There is no shared default row and no default values. A company that has
-- never saved its settings gets a clear "not set up yet" answer from
-- get_company_settings, never another company's choice or a made-up one.
--
-- Read by get_company_settings (through a Workers KV cache keyed
-- org:<orgId>:settings) and written only by update_company_settings, which is
-- for company admins.

create table public.company_settings (
  org_id                  text primary key check (org_id <> ''),
  -- ISO 4217 code, such as PKR, USD or EUR.
  currency                char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- The month the company's fiscal year starts: 1 (January) to 12 (December).
  fiscal_year_start_month smallint not null check (fiscal_year_start_month between 1 and 12),
  -- Orders at or above this amount (in the company's currency) count as large
  -- sales, for example ones that need an admin's attention.
  sales_threshold         numeric(14, 2) not null check (sales_threshold >= 0),
  updated_at              timestamptz not null default now(),
  -- Who last changed them (a user ID from the verified token), for the record.
  updated_by              text not null check (updated_by <> '')
);

-- Same guard as every business table (migration 0006): the connector sees and
-- writes only the company set for the current transaction, and fails closed.
alter table public.company_settings enable row level security;
alter table public.company_settings force  row level security;
create policy tenant_isolation on public.company_settings for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Read, create and change a company's row. Not DELETE: no tool removes
-- settings. Not TRUNCATE, which row-level security doesn't filter.
grant select, insert, update on public.company_settings to stockroom_app;
revoke truncate on public.company_settings from public, stockroom_app, current_user;
