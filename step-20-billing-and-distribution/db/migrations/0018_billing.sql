-- 0018: billing (step 20, BILLING.md). Which plan each company pays for, and
-- which Stripe events have already been applied to it.
--
-- The source of truth for plans. The per-call check reads a copy kept in the
-- company's CompanyUsage Durable Object (src/billing/company-usage.ts), which
-- the Stripe webhook refreshes after every change here, so a tool call never
-- wakes Neon just to check the plan.
--
-- Billing is the operator's record, not the company's business data, so it
-- always lives in the SHARED database, even for an enterprise-tier company
-- whose sales are in its own Neon project (src/db/billing.ts). Running this
-- file on a dedicated database too (npm run db:migrate:all) only creates
-- empty tables there.
--
-- Like every company table, both have org_id first in every key and forced
-- row-level security (tests/rls.test.ts checks this from the catalog). The
-- webhook arrives with no signed-in company, so it learns the company from
-- the auth database's billing_checkouts table (D1 migration 0004), the
-- server's own record of the Checkout session it created, never from the
-- event's metadata, and only then opens this company's transaction.
--
-- A company with no row is on the Free plan. No tool writes these tables:
-- only the Stripe webhook does. Additive: older steps' code never touches them.

create table public.company_plans (
  org_id                 text primary key check (org_id <> ''),
  plan                   text not null check (plan in ('free', 'pro', 'team')),
  -- active: paid up. past_due: a renewal failed and Stripe is retrying (calls
  -- still allowed). canceled: the subscription ended (the company is on Free).
  status                 text not null check (status in ('active', 'past_due', 'canceled')),
  stripe_customer_id     text check (stripe_customer_id is null or stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id text check (stripe_subscription_id is null or stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  current_period_end     timestamptz,
  -- The "created" time (Unix seconds) of the newest Stripe event applied to
  -- this row. An OLDER event that arrives later is ignored, so a late
  -- "subscription updated" can never undo a cancellation that came after it.
  applied_event_created  bigint not null default 0 check (applied_event_created >= 0),
  updated_at             timestamptz not null default now()
);

-- The Stripe events already applied to each company: Stripe retries until it
-- gets a 2xx, so the same event can arrive twice; it is applied once. Written
-- in the same transaction as the plan change it caused.
create table public.stripe_events (
  org_id      text not null check (org_id <> ''),
  event_id    text not null check (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  event_type  text not null check (char_length(event_type) between 1 and 100),
  received_at timestamptz not null default now(),
  primary key (org_id, event_id)
);

-- Every Checkout session change_plan created, recorded against the company
-- it was created for (by a signed-in admin of that company). The webhook acts
-- on a session only inside the transaction of the company that has it here,
-- so an event can never change a company that didn't start that checkout.
create table public.billing_checkout_sessions (
  org_id       text not null check (org_id <> ''),
  session_id   text not null check (session_id ~ '^cs_[A-Za-z0-9_]{1,250}$'),
  -- The admin who started it (a user ID from the verified token), for the record.
  created_by   text not null check (created_by <> ''),
  plan         text not null check (plan in ('pro', 'team')),
  created_at   timestamptz not null default now(),
  completed_at timestamptz,
  primary key (org_id, session_id)
);

-- Same guard as every business table (migration 0006): the connector sees
-- and writes only the company set for the current transaction.
alter table public.billing_checkout_sessions enable row level security;
alter table public.billing_checkout_sessions force  row level security;
create policy tenant_isolation on public.billing_checkout_sessions for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.company_plans enable row level security;
alter table public.company_plans force  row level security;
create policy tenant_isolation on public.company_plans for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.stripe_events enable row level security;
alter table public.stripe_events force  row level security;
create policy tenant_isolation on public.stripe_events for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The plan is read, created and changed; an applied event is only recorded
-- and looked up. Nothing is deleted by the app, and TRUNCATE (which
-- row-level security doesn't filter) is revoked from everyone, the owner too.
grant select, insert, update on public.company_plans to stockroom_app;
grant select, insert on public.stripe_events to stockroom_app;
grant select, insert, update on public.billing_checkout_sessions to stockroom_app;
revoke delete, truncate on public.company_plans, public.billing_checkout_sessions from public, stockroom_app, current_user;
revoke update, delete, truncate on public.stripe_events from public, stockroom_app, current_user;
