-- 0011: bulk order imports through Cloudflare Queues (step 12).
--
-- bulk_import_orders records one row in imports, then puts the CSV's orders on
-- the order-imports queue, about 50 lines per message. The queue consumer
-- writes each message's orders in ONE transaction, together with a row in
-- import_batches that says "this message is done". Delivery is at least once,
-- so the same message can arrive twice:
--   - import_batches says the whole message was already written: skip it;
--   - orders.source_import_id + source_row (unique per company) is the
--     backstop: one CSV order can never become two orders.
-- Rows that can't be imported (unknown product, bad date...) are recorded in
-- import_row_errors with a reason, for get_import_status to report.

-- Where an imported order came from. Null for orders made any other way.
alter table public.orders
  add column source_import_id uuid,
  -- The CSV line (1 = the first line after the header) where the order starts.
  add column source_row       integer check (source_row > 0),
  -- The order's own reference in the customer's old system (order_ref).
  add column source_ref       text check (char_length(source_ref) <= 100),
  add constraint orders_source_complete
    check ((source_import_id is null) = (source_row is null));

-- The idempotency backstop: per company, one order per import and CSV line.
create unique index orders_import_source
  on public.orders (org_id, source_import_id, source_row)
  where source_import_id is not null;

create table public.imports (
  org_id        text not null check (org_id <> ''),
  import_id     uuid not null,
  -- The user who started it (a user ID from the verified token). The consumer
  -- re-checks that this user is still an admin of the company before each message.
  created_by    text not null check (created_by <> ''),
  file_name     text check (char_length(file_name) <= 120),
  status        text not null default 'queued'
                check (status in ('queued', 'running', 'done', 'done_with_errors', 'refused', 'failed')),
  rows_total    integer not null check (rows_total > 0),
  orders_total  integer not null check (orders_total > 0),
  batches_total integer not null check (batches_total > 0),
  -- Why an import was refused or failed, in words the model can pass on.
  reason        text check (char_length(reason) <= 500),
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  primary key (org_id, import_id)
);
create index imports_by_user on public.imports (org_id, created_by, created_at desc);

-- One row per queue message fully written (orders and failed rows together).
create table public.import_batches (
  org_id      text not null,
  import_id   uuid not null,
  batch_no    integer not null check (batch_no >= 0),
  finished_at timestamptz not null default now(),
  primary key (org_id, import_id, batch_no),
  foreign key (org_id, import_id) references public.imports (org_id, import_id) on delete cascade
);

-- One row per CSV line that wasn't imported, with the reason.
create table public.import_row_errors (
  org_id     text not null,
  import_id  uuid not null,
  row_number integer not null check (row_number > 0),
  reason     text not null check (reason <> '' and char_length(reason) <= 300),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id) references public.imports (org_id, import_id) on delete cascade
);

-- Same guard as every business table (migration 0006): the connector sees and
-- writes only the company set for the current transaction, and fails closed.
alter table public.imports enable row level security;
alter table public.imports force  row level security;
create policy tenant_isolation on public.imports for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.import_batches enable row level security;
alter table public.import_batches force  row level security;
create policy tenant_isolation on public.import_batches for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.import_row_errors enable row level security;
alter table public.import_row_errors force  row level security;
create policy tenant_isolation on public.import_row_errors for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Read, add and update (an import's status). Not DELETE: no tool removes an
-- import's record. Not TRUNCATE, which row-level security doesn't filter.
grant select, insert, update on public.imports, public.import_batches, public.import_row_errors to stockroom_app;
revoke truncate on public.imports, public.import_batches, public.import_row_errors from public, stockroom_app, current_user;
