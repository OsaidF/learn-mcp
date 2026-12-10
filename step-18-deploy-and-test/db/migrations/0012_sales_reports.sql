-- 0012: year-end sales reports, built by a Cloudflare Workflow (step 13).
--
-- start_sales_report records one row here, then starts a SalesReportWorkflow
-- instance whose ID is report_id. The Workflow updates the row as it goes
-- (running -> awaiting_approval -> published, or refused / expired / failed),
-- and saves the finished report in it. Neon, not the Workflows engine, is the
-- source of truth: Cloudflare forgets a finished run after a few days, the
-- report stays here.
--
-- Every write the Workflow makes is CONDITIONAL on the status it expects
-- (update ... where status = 'running'), so a step that is retried, or runs
-- twice, changes nothing the second time.

create table public.sales_reports (
  org_id        text not null check (org_id <> ''),
  -- Also the Workflow instance ID (env.SALES_REPORT.get(report_id)).
  report_id     uuid not null,
  -- The user who started it (a user ID from the verified token). The Workflow
  -- re-checks that this user is still a member before each write.
  created_by    text not null check (created_by <> ''),
  year          integer not null check (year between 2000 and 2100),
  status        text not null default 'queued'
                check (status in ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The Workflow step it is on, in words get_report_status can show.
  current_step  text check (char_length(current_step) <= 100),
  pages_done    integer not null default 0 check (pages_done >= 0),
  -- Why a report was refused, expired or failed, in words the model can pass on.
  reason        text check (char_length(reason) <= 500),
  -- The finished report (totals, months, top products and customers): small,
  -- a few KB, written once by the save-report step.
  report        jsonb,
  approved_by   text check (approved_by <> ''),
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  published_at  timestamptz,
  primary key (org_id, report_id),
  -- Published means approved: never one without the other.
  constraint sales_reports_published_approved
    check ((status = 'published') = (approved_by is not null and published_at is not null))
);
create index sales_reports_by_user on public.sales_reports (org_id, created_by, created_at desc);
create index sales_reports_by_company on public.sales_reports (org_id, created_at desc);

-- At most one report in progress per user and year: starting the same report
-- twice returns the one already running instead of building it again.
create unique index sales_reports_one_active
  on public.sales_reports (org_id, created_by, year)
  where status in ('queued', 'running', 'awaiting_approval');

-- Same guard as every business table (migration 0006): the connector sees and
-- writes only the company set for the current transaction, and fails closed.
alter table public.sales_reports enable row level security;
alter table public.sales_reports force  row level security;
create policy tenant_isolation on public.sales_reports for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Read, add and update (a report's status). Not DELETE: no tool removes a
-- report. Not TRUNCATE, which row-level security doesn't filter.
grant select, insert, update on public.sales_reports to stockroom_app;
revoke truncate on public.sales_reports from public, stockroom_app, current_user;
