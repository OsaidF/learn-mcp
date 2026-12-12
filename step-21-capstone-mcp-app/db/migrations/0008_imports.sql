-- 0008: CSV imports through Cloudflare Queues (the Queues extra, step 12).
--
-- start_import records an import here, puts its rows on the imports queue in
-- messages of up to 100 rows, and answers at once. The queue consumer writes
-- each message in one transaction and records it in import_batches, so a
-- message delivered twice (Queues deliver at least once) is written once.
-- Rows that can't be imported are kept in import_row_errors with the reason.
--
-- Two kinds:
--   price_list   a supplier's prices: upserts supplier_products (idempotent by key)
--   stock_count  a physical count: one 'count' movement per row whose count
--                differs from on hand, keyed import:<import_id>:<row>, so the
--                ledger's unique (org_id, idempotency_key) makes it once only.

create table public.imports (
  org_id        text not null check (org_id <> ''),
  import_id     uuid not null,
  kind          text not null check (kind in ('price_list', 'stock_count')),
  -- The user who started it (from the verified token). The consumer re-checks
  -- their current membership and role before each message.
  created_by    text not null check (created_by <> ''),
  file_name     text check (char_length(file_name) <= 120),
  status        text not null default 'queued'
                check (status in ('queued', 'running', 'done', 'done_with_errors', 'refused', 'failed')),
  rows_total    integer not null check (rows_total > 0),
  batches_total integer not null check (batches_total > 0),
  -- Why an import was refused or failed, in words the model can pass on.
  reason        text check (char_length(reason) <= 500),
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  primary key (org_id, import_id)
);
create index imports_by_user on public.imports (org_id, created_by, created_at desc);

create table public.import_batches (
  org_id      text not null check (org_id <> ''),
  import_id   uuid not null,
  batch_no    integer not null check (batch_no >= 0),
  -- Rows of this message written (or already as counted: a count equal to on hand).
  rows_ok     integer not null check (rows_ok >= 0),
  finished_at timestamptz not null default now(),
  primary key (org_id, import_id, batch_no),
  foreign key (org_id, import_id) references public.imports (org_id, import_id)
);

create table public.import_row_errors (
  org_id     text not null check (org_id <> ''),
  import_id  uuid not null,
  row_number integer not null check (row_number > 0),
  reason     text not null check (reason <> '' and char_length(reason) <= 300),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id) references public.imports (org_id, import_id)
);

do $$
declare
  t text;
begin
  foreach t in array array['imports', 'import_batches', 'import_row_errors'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format(
      'create policy tenant_isolation on public.%I for all to stockroom_app
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))', t);
    execute format('revoke truncate on public.%I from public, stockroom_app, current_user', t);
  end loop;
end
$$;

-- No DELETE: an import's record is its audit trail.
grant select, insert, update on public.imports, public.import_batches, public.import_row_errors to stockroom_app;
