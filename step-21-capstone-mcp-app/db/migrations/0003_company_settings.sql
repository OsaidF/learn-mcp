-- 0003: each company's settings (src/db/settings.ts), set by its owner with
-- update_company_settings and cached in Workers KV under org:<orgId>:settings.
-- No defaults for currency or the threshold: a company that hasn't chosen is
-- told so, never handed someone else's choice (book lesson 19.11).

create table public.company_settings (
  org_id               text primary key check (org_id <> ''),
  -- ISO 4217 code, such as PKR, USD or EUR.
  currency             char(3) not null check (currency ~ '^[A-Z]{3}$'),
  -- IANA time zone, such as Asia/Karachi. Checked by the tool against the
  -- runtime's list; here only its shape.
  timezone             text not null default 'UTC' check (timezone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$'),
  -- A stock adjustment of more than this many units (up or down) needs a manager.
  adjustment_threshold integer not null check (adjustment_threshold between 0 and 1000000),
  updated_at           timestamptz not null default now(),
  -- Who last changed them (a user ID from the verified token), for the record.
  updated_by           text not null check (updated_by <> '')
);

alter table public.company_settings enable row level security;
alter table public.company_settings force  row level security;
create policy tenant_isolation on public.company_settings for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert, update on public.company_settings to stockroom_app;
revoke truncate on public.company_settings from public, stockroom_app, current_user;
