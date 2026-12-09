-- 0013: sales reports as MCP tasks (step 14).
--
-- A report now covers a range of whole months (up to 36), not only one
-- calendar year, and a report longer than 12 months waits for the user who
-- started it to confirm its size first. So a report row gains:
--   period_start, period_end  the months it covers: the first day of the first
--                             month, and the first day AFTER the last month
--                             (exclusive, so "order_date < period_end" is exact)
--   awaiting_confirmation     a status: built nothing yet, waiting for the
--                             user's answer (the task's input_required)
--   cancelled                 a status: the user cancelled the task, declined
--                             the size, didn't answer, or was removed from the
--                             company while it waited (the reason says which)
--   orders_total, pages_total what the run will read, counted before it
--                             starts, so progress can say "page 2 of 4"
--   updated_at                when the row last changed: the task's lastUpdatedAt
--
-- BACKWARD COMPATIBLE, on purpose. An enterprise company's own database is
-- shared by every step's Worker (steps 7 to 14 all route that company there),
-- and step 13's code inserts a report with only a year and relies on the
-- one-report-per-user-and-year index for ON CONFLICT. So this migration only
-- ADDS: the period is filled in from the year when an insert leaves it out,
-- and that index stays. `year` now means the first year of the period.

alter table public.sales_reports
  add column period_start date,
  add column period_end   date,
  add column orders_total integer check (orders_total >= 0),
  add column pages_total  integer check (pages_total >= 0),
  add column updated_at   timestamptz not null default now();

-- Every report so far is one calendar year.
update public.sales_reports
   set period_start = make_date(year, 1, 1),
       period_end   = make_date(year + 1, 1, 1),
       updated_at   = coalesce(published_at, finished_at, created_at)
 where period_start is null;

-- An insert that names only a year (step 13's) covers that calendar year.
create function public.sales_reports_default_period() returns trigger
  language plpgsql as $$
begin
  if new.period_start is null and new.period_end is null then
    new.period_start := make_date(new.year, 1, 1);
    new.period_end   := make_date(new.year + 1, 1, 1);
  end if;
  return new;
end $$;

create trigger sales_reports_default_period before insert on public.sales_reports
  for each row execute function public.sales_reports_default_period();

alter table public.sales_reports
  alter column period_start set not null,
  alter column period_end   set not null,
  add constraint sales_reports_period_whole_months check (
    extract(day from period_start) = 1 and extract(day from period_end) = 1
    and period_end > period_start
    and period_end <= period_start + interval '36 months'
    and extract(year from period_start) = year
  );

alter table public.sales_reports drop constraint sales_reports_status_check;
alter table public.sales_reports add constraint sales_reports_status_check
  check (status in ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));

-- sales_reports_one_active (one report in progress per user and YEAR, 0012)
-- stays as it is, for the reason above. A period counts under its first
-- year, so a user builds one report starting in a given year at a time.

-- updated_at follows every change, whoever makes it (the Workflow, a tool,
-- tasks/cancel), so no write can forget it.
create function public.sales_reports_touch() returns trigger
  language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger sales_reports_touch before update on public.sales_reports
  for each row execute function public.sales_reports_touch();
