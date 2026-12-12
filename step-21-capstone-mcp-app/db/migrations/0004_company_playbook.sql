-- 0004: each company's purchasing playbook (src/db/playbook.ts): its written
-- reorder rules and who approves which purchase orders. Written by managers
-- with update_company_playbook, and served back to that company only as the
-- company-playbook skill (src/skills/playbook.ts), quoted as data.

create table public.company_playbook (
  org_id        text primary key check (org_id <> ''),
  -- Written procedures, such as "Split orders over 5000 across two suppliers".
  reorder_rules text[] not null default '{}',
  -- Who approves what, such as "Ali approves anything from FreshCo".
  approvers     text[] not null default '{}',
  updated_at    timestamptz not null default now(),
  updated_by    text not null check (updated_by <> ''),
  -- The same limits as the tool's input schema (PLAYBOOK_LIMITS), so a write
  -- that skips the tool can't store more than the skill expects. (A CHECK
  -- can't loop over elements, so each list's total length is capped.)
  constraint reorder_rules_limits check (
    cardinality(reorder_rules) <= 15 and char_length(array_to_string(reorder_rules, '')) <= 3000
  ),
  constraint approvers_limits check (
    cardinality(approvers) <= 5 and char_length(array_to_string(approvers, '')) <= 1000
  )
);

alter table public.company_playbook enable row level security;
alter table public.company_playbook force  row level security;
create policy tenant_isolation on public.company_playbook for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert, update on public.company_playbook to stockroom_app;
revoke truncate on public.company_playbook from public, stockroom_app, current_user;
