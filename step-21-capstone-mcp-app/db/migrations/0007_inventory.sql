-- 0007: the inventory core (NOTES.md, "Neon tables"): suppliers, products,
-- what each supplier sells, the stock ledger, and purchase orders with their
-- lines. In third normal form: a fact lives in one place, and stock on hand is
-- never stored, only added up from the ledger (the stock_levels view).
--
-- Every table follows 0001's rules: org_id first in every key, row-level
-- security enabled and FORCED with one policy for stockroom_app, only the
-- grants each table needs, and no TRUNCATE.
--
-- Foreign keys are composite, (org_id, id), so a row can only ever point at a
-- row of the SAME company: even a bug that passed another company's ID would
-- fail the key, not link two companies' data.

-- --- suppliers -------------------------------------------------------------------

create table public.suppliers (
  org_id         text not null check (org_id <> ''),
  supplier_id    uuid not null default gen_random_uuid(),
  name           text not null check (length(name) between 2 and 120),
  email          text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone          text check (phone is null or length(phone) between 5 and 40),
  lead_time_days integer not null default 7 check (lead_time_days between 0 and 365),
  payment_terms  text check (payment_terms is null or length(payment_terms) <= 60),
  -- The supplier's short written terms (returns, minimums, delivery days),
  -- served as reference data. Company-written text: returned as untrusted data.
  terms_text     text check (terms_text is null or length(terms_text) <= 2000),
  notes          text check (notes is null or length(notes) <= 500),
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (org_id, supplier_id)
);
-- One supplier per name per company, whatever the case: "Acme" and "ACME" are the same supplier.
create unique index suppliers_name on public.suppliers (org_id, lower(name));

-- --- products --------------------------------------------------------------------

create table public.products (
  org_id                text not null check (org_id <> ''),
  product_id            uuid not null default gen_random_uuid(),
  -- Stored in upper case, so look-ups by SKU never depend on how it was typed.
  sku                   text not null check (sku ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
  name                  text not null check (length(name) between 2 and 120),
  unit                  text not null default 'each' check (unit ~ '^[a-z]{1,12}$'),
  unit_cost             numeric(12, 2) not null default 0 check (unit_cost >= 0),
  reorder_point         integer not null default 0 check (reorder_point between 0 and 1000000),
  reorder_qty           integer not null default 0 check (reorder_qty between 0 and 1000000),
  preferred_supplier_id uuid,
  active                boolean not null default true,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  primary key (org_id, product_id),
  unique (org_id, sku),
  foreign key (org_id, preferred_supplier_id) references public.suppliers (org_id, supplier_id)
);

-- --- what each supplier sells, at what price --------------------------------------

create table public.supplier_products (
  org_id        text not null check (org_id <> ''),
  supplier_id   uuid not null,
  product_id    uuid not null,
  supplier_sku  text check (supplier_sku is null or length(supplier_sku) between 1 and 40),
  unit_price    numeric(12, 2) not null check (unit_price >= 0),
  min_order_qty integer not null default 1 check (min_order_qty between 1 and 1000000),
  primary key (org_id, supplier_id, product_id),
  foreign key (org_id, supplier_id) references public.suppliers (org_id, supplier_id),
  foreign key (org_id, product_id) references public.products (org_id, product_id)
);

-- --- purchase orders -------------------------------------------------------------

create table public.purchase_orders (
  org_id           text not null check (org_id <> ''),
  po_id            uuid not null default gen_random_uuid(),
  -- PO-1001, PO-1002... per company, assigned under a per-company lock (src/db/purchase-orders.ts).
  po_number        text not null check (po_number ~ '^PO-[0-9]{1,9}$'),
  supplier_id      uuid not null,
  status           text not null default 'draft'
                   check (status in ('draft', 'submitted', 'approved', 'partially_received', 'received', 'cancelled')),
  notes            text check (notes is null or length(notes) <= 500),
  expected_date    date,
  -- User IDs from the verified token, for the record.
  created_by       text not null check (created_by <> ''),
  submitted_by     text,
  submitted_at     timestamptz,
  approved_by      text,
  approved_at      timestamptz,
  cancelled_by     text,
  cancelled_at     timestamptz,
  cancel_reason    text check (cancel_reason is null or length(cancel_reason) <= 200),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (org_id, po_id),
  unique (org_id, po_number),
  foreign key (org_id, supplier_id) references public.suppliers (org_id, supplier_id),
  -- An approved order always says who approved it and when.
  check (status not in ('approved', 'partially_received', 'received') or (approved_by is not null and approved_at is not null))
);
create index purchase_orders_by_status on public.purchase_orders (org_id, status, created_at desc);

create table public.purchase_order_lines (
  org_id       text not null check (org_id <> ''),
  po_id        uuid not null,
  line_no      integer not null check (line_no between 1 and 100),
  product_id   uuid not null,
  qty_ordered  integer not null check (qty_ordered between 1 and 1000000),
  unit_price   numeric(12, 2) not null check (unit_price >= 0),
  qty_received integer not null default 0,
  primary key (org_id, po_id, line_no),
  -- One line per product per order: receiving can then name the product.
  unique (org_id, po_id, product_id),
  foreign key (org_id, po_id) references public.purchase_orders (org_id, po_id),
  foreign key (org_id, product_id) references public.products (org_id, product_id),
  check (qty_received between 0 and qty_ordered)
);

-- --- the stock ledger --------------------------------------------------------------

-- Append-only: a mistake is corrected with another movement, never by editing
-- history, so the connector may only read and insert.
create table public.stock_movements (
  org_id          text not null check (org_id <> ''),
  movement_id     uuid not null default gen_random_uuid(),
  product_id      uuid not null,
  qty_delta       integer not null check (qty_delta <> 0 and qty_delta between -1000000 and 1000000),
  reason          text not null check (reason in ('receipt', 'sale', 'adjustment', 'count', 'return')),
  po_id           uuid,
  po_line_no      integer,
  -- Makes a retried call harmless: the same key twice records one movement.
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9:._-]{1,120}$'),
  note            text check (note is null or length(note) <= 200),
  created_by      text not null check (created_by <> ''),
  created_at      timestamptz not null default now(),
  primary key (org_id, movement_id),
  unique (org_id, idempotency_key),
  foreign key (org_id, product_id) references public.products (org_id, product_id),
  foreign key (org_id, po_id, po_line_no) references public.purchase_order_lines (org_id, po_id, line_no),
  -- A receipt always says which order line it was for, and only a receipt does.
  check ((reason = 'receipt') = (po_id is not null and po_line_no is not null))
);
create index stock_movements_by_product on public.stock_movements (org_id, product_id, created_at desc);

-- Stock on hand, added up from the ledger. security_invoker makes the view run
-- with the CALLER's rights, so row-level security on both tables applies to it
-- (a default view runs with its owner's rights and would bypass it).
create view public.stock_levels with (security_invoker = true) as
  select p.org_id,
         p.product_id,
         coalesce(sum(m.qty_delta), 0)::integer as on_hand
    from public.products p
    left join public.stock_movements m on m.org_id = p.org_id and m.product_id = p.product_id
   group by p.org_id, p.product_id;

-- --- row-level security, grants -----------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['suppliers', 'products', 'supplier_products', 'purchase_orders', 'purchase_order_lines', 'stock_movements'] loop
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

-- No DELETE anywhere: products and suppliers are archived (active = false),
-- orders are cancelled, and the ledger is append-only.
grant select, insert, update on public.suppliers, public.products, public.supplier_products,
                               public.purchase_orders, public.purchase_order_lines to stockroom_app;
grant select, insert on public.stock_movements to stockroom_app;
grant select on public.stock_levels to stockroom_app;
