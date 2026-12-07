-- 0010: each company's sales playbook (step 10, Skills over MCP).
--
-- The server renders this row into the company-playbook skill for that
-- company's users only (src/skills/playbook.ts). It is plain data: a target,
-- some product terms and the steps to get a review signed off. A company
-- admin writes it with update_company_playbook; nobody writes instructions
-- for the model here, and the skill quotes these values as data.
--
-- No default row: a company that hasn't written a playbook simply isn't
-- offered the skill.

create table public.company_playbook (
  org_id                 text primary key check (org_id <> ''),
  -- Revenue the company aims for each month, in its own currency (from
  -- company_settings). Null when it hasn't set one.
  monthly_revenue_target numeric(14, 2) check (monthly_revenue_target >= 0),
  -- Short, one-line terms, such as "Net 30 for wholesale accounts".
  product_terms          text[] not null default '{}',
  -- The steps a monthly review needs before it is final, in order.
  sign_off_steps         text[] not null default '{}',
  updated_at             timestamptz not null default now(),
  updated_by             text not null check (updated_by <> ''),

  -- The same limits as the tool's input schema (src/db/playbook.ts), so a
  -- write that skips the tool can't store more than the skill expects.
  -- (A CHECK can't loop over elements, so each list's total length is capped.)
  constraint product_terms_limits check (
    cardinality(product_terms) <= 10 and char_length(array_to_string(product_terms, '')) <= 2000
  ),
  constraint sign_off_steps_limits check (
    cardinality(sign_off_steps) <= 8 and char_length(array_to_string(sign_off_steps, '')) <= 1600
  )
);

-- Same guard as every business table (migrations 0006 and 0007): the connector
-- sees and writes only the company set for the current transaction, and fails closed.
alter table public.company_playbook enable row level security;
alter table public.company_playbook force  row level security;
create policy tenant_isolation on public.company_playbook for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Read, create and change a company's row. Not DELETE: no tool removes a
-- playbook. Not TRUNCATE, which row-level security doesn't filter.
grant select, insert, update on public.company_playbook to stockroom_app;
revoke truncate on public.company_playbook from public, stockroom_app, current_user;
