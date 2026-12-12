-- 0002: the audit log (step 16): one row per tool call, written by
-- src/audit/audit.ts. Argument NAMES only, never their values, so the log
-- never holds a customer's or supplier's details or a typed confirmation.
-- Append-only: the connector may insert and read its own company's rows, but
-- never change or delete one, so a compromised Worker can't cover its tracks.

create table public.audit_log (
  org_id      text not null check (org_id <> ''),
  audit_id    uuid not null default gen_random_uuid(),
  at          timestamptz not null default now(),
  -- The verified user, or a service name (service:...) for work with no person behind it.
  user_id     text not null check (user_id <> '' and char_length(user_id) <= 100),
  -- The OAuth client the call came through (azp), so a misbehaving app can be found.
  client_id   text check (client_id is null or char_length(client_id) <= 200),
  tool        text not null check (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  outcome     text not null check (outcome in ('ok', 'error', 'refused', 'rate_limited', 'confirm_asked', 'task')),
  duration_ms integer not null check (duration_ms >= 0),
  request_id  text not null check (char_length(request_id) between 1 and 100),
  -- Argument names only, never values.
  arg_names   text[] not null default '{}' check (cardinality(arg_names) <= 20),
  primary key (org_id, audit_id)
);

create index audit_log_by_time on public.audit_log (org_id, at desc);
create index audit_log_by_user on public.audit_log (org_id, user_id, at desc);

alter table public.audit_log enable row level security;
alter table public.audit_log force  row level security;
create policy tenant_isolation on public.audit_log for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert on public.audit_log to stockroom_app;
revoke update, delete, truncate on public.audit_log from public, stockroom_app;
revoke truncate on public.audit_log from public, stockroom_app, current_user;
