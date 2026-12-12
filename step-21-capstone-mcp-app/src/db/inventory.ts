import type { Product, StockRow, Supplier } from "../schemas/inventory";
import type { Row, Tx } from "./tenant";

// Products, stock and suppliers (migration 0007), always inside the caller's
// company transaction (forTenant). $1 is the company in every query, added by
// tx.queryForCompany; row-level security is the second guard behind it.
// numeric columns are cast to float8 so they come back as numbers.

// Units on order: on submitted or approved orders, not yet received.
const ON_ORDER = `
  coalesce((select sum(l.qty_ordered - l.qty_received)
              from purchase_order_lines l
              join purchase_orders o on o.org_id = l.org_id and o.po_id = l.po_id
             where l.org_id = p.org_id and l.product_id = p.product_id
               and o.status in ('submitted', 'approved', 'partially_received')), 0)::int`;

const STOCK_COLUMNS = `
  p.sku, p.name, p.unit, s_lvl.on_hand, p.reorder_point, ${ON_ORDER} as on_order,
  (s_lvl.on_hand <= p.reorder_point) as low, sup.name as preferred_supplier, p.active`;

const STOCK_FROM = `
  from products p
  join stock_levels s_lvl on s_lvl.org_id = p.org_id and s_lvl.product_id = p.product_id
  left join suppliers sup on sup.org_id = p.org_id and sup.supplier_id = p.preferred_supplier_id`;

/** Escapes % and _ so the user's words are matched literally inside ILIKE. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export type StockFilters = { query?: string; lowOnly: boolean; includeArchived: boolean };

export async function listStock(tx: Tx, filters: StockFilters, page: number, pageSize: number): Promise<{ rows: StockRow[]; total: number }> {
  const where = `
    where p.org_id = $1
      and ($2::text is null or p.sku ilike $2 or p.name ilike $2)
      and ($3::boolean = false or s_lvl.on_hand <= p.reorder_point)
      and ($4::boolean or p.active)`;
  const params = [filters.query ? likePattern(filters.query) : null, filters.lowOnly, filters.includeArchived];
  const rows = await tx.queryForCompany(
    `select ${STOCK_COLUMNS}, count(*) over ()::int as total ${STOCK_FROM} ${where}
      order by (s_lvl.on_hand <= p.reorder_point) desc, p.sku
      limit $5 offset $6`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  let total = rows.length > 0 ? Number(rows[0]!.total) : 0;
  // A page past the end has no row to carry the count: ask for it.
  if (rows.length === 0 && page > 1) {
    total = Number((await tx.queryForCompany(`select count(*)::int as n ${STOCK_FROM} ${where}`, params))[0]!.n);
  }
  return { rows: rows.map(toStockRow), total };
}

function toStockRow(r: Row): StockRow {
  return {
    sku: String(r.sku),
    name: String(r.name),
    unit: String(r.unit),
    on_hand: Number(r.on_hand),
    reorder_point: Number(r.reorder_point),
    on_order: Number(r.on_order),
    low: Boolean(r.low),
    preferred_supplier: r.preferred_supplier === null ? null : String(r.preferred_supplier),
    active: Boolean(r.active),
  };
}

export async function getProduct(tx: Tx, sku: string): Promise<Product | null> {
  const [row] = await tx.queryForCompany(
    `select p.product_id, ${STOCK_COLUMNS}, p.unit_cost::float8 as unit_cost, p.reorder_qty ${STOCK_FROM}
      where p.org_id = $1 and p.sku = $2`,
    [sku],
  );
  if (!row) return null;
  const suppliers = await tx.queryForCompany(
    `select s.name, sp.unit_price::float8 as unit_price, sp.min_order_qty, sp.supplier_sku
       from supplier_products sp join suppliers s on s.org_id = sp.org_id and s.supplier_id = sp.supplier_id
      where sp.org_id = $1 and sp.product_id = $2 order by sp.unit_price, s.name`,
    [row.product_id],
  );
  const movements = await tx.queryForCompany(
    `select to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, m.qty_delta, m.reason, o.po_number, m.note
       from stock_movements m left join purchase_orders o on o.org_id = m.org_id and o.po_id = m.po_id
      where m.org_id = $1 and m.product_id = $2 order by m.created_at desc limit 10`,
    [row.product_id],
  );
  return {
    ...toStockRow(row),
    unit_cost: Number(row.unit_cost),
    reorder_qty: Number(row.reorder_qty),
    suppliers: suppliers.map((s) => ({
      name: String(s.name),
      unit_price: Number(s.unit_price),
      min_order_qty: Number(s.min_order_qty),
      supplier_sku: s.supplier_sku === null ? null : String(s.supplier_sku),
    })),
    recent_movements: movements.map((m) => ({
      at: String(m.at),
      qty_delta: Number(m.qty_delta),
      reason: String(m.reason),
      po_number: m.po_number === null ? null : String(m.po_number),
      note: m.note === null ? null : String(m.note),
    })),
  };
}

/** Up to three SKUs that look like what the user typed, for "did you mean". */
export async function similarSkus(tx: Tx, text: string): Promise<string[]> {
  const stem = text.replace(/[^A-Za-z0-9]/g, "").slice(0, 6);
  const rows = await tx.queryForCompany(
    `select sku from products
      where org_id = $1 and (sku ilike $2 or name ilike $2 or regexp_replace(sku, '[^A-Z0-9]', '', 'g') ilike $3)
      order by sku limit 3`,
    [likePattern(text), `${stem}%`],
  );
  return rows.map((r) => String(r.sku));
}

/** Product IDs (and names) for the given SKUs; a SKU that isn't there is left out. */
export async function productsBySku(tx: Tx, skus: string[]): Promise<Map<string, { productId: string; name: string; unitCost: number; active: boolean }>> {
  const rows = await tx.queryForCompany(
    `select sku, product_id, name, unit_cost::float8 as unit_cost, active from products where org_id = $1 and sku = any($2::text[])`,
    [skus],
  );
  return new Map(rows.map((r) => [String(r.sku), { productId: String(r.product_id), name: String(r.name), unitCost: Number(r.unit_cost), active: Boolean(r.active) }]));
}

export async function onHand(tx: Tx, productId: string): Promise<number> {
  const [row] = await tx.queryForCompany(`select on_hand from stock_levels where org_id = $1 and product_id = $2`, [productId]);
  return Number(row?.on_hand ?? 0);
}

// --- stock movements ---------------------------------------------------------------

export type MovementInput = { productId: string; qtyDelta: number; reason: "sale" | "adjustment" | "count" | "return"; key: string; note: string | null; userId: string };

/** Records one movement. Returns false (and records nothing) if the key was used before. */
export async function insertMovement(tx: Tx, m: MovementInput): Promise<boolean> {
  const rows = await tx.queryForCompany(
    `insert into stock_movements (org_id, product_id, qty_delta, reason, idempotency_key, note, created_by)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (org_id, idempotency_key) do nothing returning movement_id`,
    [m.productId, m.qtyDelta, m.reason, m.key, m.note, m.userId],
  );
  return rows.length > 0;
}

/** What an earlier movement with this key recorded, to tell a retry from a reused key. */
export async function movementByKey(tx: Tx, key: string): Promise<{ productId: string; qtyDelta: number; reason: string } | null> {
  const [row] = await tx.queryForCompany(`select product_id, qty_delta, reason from stock_movements where org_id = $1 and idempotency_key = $2`, [key]);
  return row ? { productId: String(row.product_id), qtyDelta: Number(row.qty_delta), reason: String(row.reason) } : null;
}

// --- products: create, change, archive --------------------------------------------------

export type ProductChange = {
  name?: string;
  unit?: string;
  unit_cost?: number;
  reorder_point?: number;
  reorder_qty?: number;
  preferredSupplierId?: string | null;
};

/**
 * Creates the product, or changes only the given fields of an existing one.
 * Two statements rather than INSERT ... ON CONFLICT: Postgres checks NOT NULL
 * on the row to insert before it looks for a conflict, so a change that
 * leaves out the name would fail even though the product exists.
 */
export async function upsertProduct(tx: Tx, sku: string, change: ProductChange): Promise<{ created: boolean }> {
  const params = [
    sku,
    change.name ?? null,
    change.unit ?? null,
    change.unit_cost ?? null,
    change.reorder_point ?? null,
    change.reorder_qty ?? null,
    change.preferredSupplierId ?? null,
    change.preferredSupplierId !== undefined,
  ];
  const updated = await tx.queryForCompany(
    `update products set
       name                  = coalesce($3, name),
       unit                  = coalesce($4, unit),
       unit_cost             = coalesce($5, unit_cost),
       reorder_point         = coalesce($6, reorder_point),
       reorder_qty           = coalesce($7, reorder_qty),
       preferred_supplier_id = case when $9::boolean then $8::uuid else preferred_supplier_id end,
       active                = true,
       updated_at            = now()
     where org_id = $1 and sku = $2 returning sku`,
    params,
  );
  if (updated.length > 0) return { created: false };
  await tx.queryForCompany(
    `insert into products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
     values ($1, $2, $3, coalesce($4, 'each'), coalesce($5, 0), coalesce($6, 0), coalesce($7, 0), $8::uuid)`,
    params.slice(0, 7),
  );
  return { created: true };
}

/** Sets (or replaces) what a supplier charges for a product. */
export async function setSupplierPrice(tx: Tx, supplierId: string, productId: string, unitPrice: number): Promise<void> {
  await tx.queryForCompany(
    `insert into supplier_products (org_id, supplier_id, product_id, unit_price) values ($1, $2, $3, $4)
     on conflict (org_id, supplier_id, product_id) do update set unit_price = excluded.unit_price`,
    [supplierId, productId, unitPrice],
  );
}

export async function archiveProduct(tx: Tx, sku: string): Promise<boolean> {
  const rows = await tx.queryForCompany(`update products set active = false, updated_at = now() where org_id = $1 and sku = $2 returning sku`, [sku]);
  return rows.length > 0;
}

// --- suppliers -----------------------------------------------------------------------

const SUPPLIER_COLUMNS = `
  s.supplier_id, s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.terms_text, s.notes, s.active,
  (select count(*) from supplier_products sp join products p on p.org_id = sp.org_id and p.product_id = sp.product_id
    where sp.org_id = s.org_id and sp.supplier_id = s.supplier_id and p.active)::int as products,
  (select count(*) from purchase_orders o
    where o.org_id = s.org_id and o.supplier_id = s.supplier_id and o.status in ('draft', 'submitted', 'approved', 'partially_received'))::int as open_orders`;

export async function listSuppliers(tx: Tx, query: string | undefined, page: number, pageSize: number) {
  const rows = await tx.queryForCompany(
    `select ${SUPPLIER_COLUMNS}, count(*) over ()::int as total from suppliers s
      where s.org_id = $1 and ($2::text is null or s.name ilike $2) order by s.active desc, s.name limit $3 offset $4`,
    [query ? likePattern(query) : null, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map(toSupplierRow), total: rows.length > 0 ? Number(rows[0]!.total) : 0 };
}

function toSupplierRow(r: Row) {
  const text = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    name: String(r.name),
    email: text(r.email),
    phone: text(r.phone),
    lead_time_days: Number(r.lead_time_days),
    payment_terms: text(r.payment_terms),
    products: Number(r.products),
    open_orders: Number(r.open_orders),
    active: Boolean(r.active),
  };
}

/** A supplier by name, any case. */
export async function supplierByName(tx: Tx, name: string): Promise<{ supplierId: string; name: string; leadTimeDays: number } | null> {
  const [row] = await tx.queryForCompany(`select supplier_id, name, lead_time_days from suppliers where org_id = $1 and lower(name) = lower($2)`, [name]);
  return row ? { supplierId: String(row.supplier_id), name: String(row.name), leadTimeDays: Number(row.lead_time_days) } : null;
}

export async function similarSuppliers(tx: Tx, name: string): Promise<string[]> {
  const word = name.split(/\s+/)[0] ?? name;
  const rows = await tx.queryForCompany(`select name from suppliers where org_id = $1 and (name ilike $2 or name ilike $3) order by name limit 3`, [
    likePattern(name),
    likePattern(word),
  ]);
  return rows.map((r) => String(r.name));
}

export async function getSupplier(tx: Tx, name: string): Promise<Supplier | null> {
  const [row] = await tx.queryForCompany(`select ${SUPPLIER_COLUMNS} from suppliers s where s.org_id = $1 and lower(s.name) = lower($2)`, [name]);
  if (!row) return null;
  const catalog = await tx.queryForCompany(
    `select p.sku, p.name, sp.unit_price::float8 as unit_price, sp.min_order_qty
       from supplier_products sp join products p on p.org_id = sp.org_id and p.product_id = sp.product_id
      where sp.org_id = $1 and sp.supplier_id = $2 and p.active order by p.sku limit 50`,
    [row.supplier_id],
  );
  return {
    ...toSupplierRow(row),
    terms_text: row.terms_text === null ? null : String(row.terms_text),
    notes: row.notes === null ? null : String(row.notes),
    catalog: catalog.map((c) => ({ sku: String(c.sku), name: String(c.name), unit_price: Number(c.unit_price), min_order_qty: Number(c.min_order_qty) })),
  };
}

export type SupplierChange = {
  email?: string | null;
  phone?: string | null;
  lead_time_days?: number;
  payment_terms?: string | null;
  terms_text?: string | null;
  notes?: string | null;
};

/** Creates the supplier, or changes only the given fields. The name is the key: it isn't changed here. */
export async function upsertSupplier(tx: Tx, name: string, change: SupplierChange): Promise<{ created: boolean; name: string }> {
  const given = (field: keyof SupplierChange) => change[field] !== undefined;
  const rows = await tx.queryForCompany(
    `insert into suppliers (org_id, name, email, phone, lead_time_days, payment_terms, terms_text, notes)
     values ($1, $2, $3, $4, coalesce($5, 7), $6, $7, $8)
     on conflict (org_id, lower(name)) do update set
       email          = case when $9::boolean  then excluded.email          else suppliers.email end,
       phone          = case when $10::boolean then excluded.phone          else suppliers.phone end,
       lead_time_days = coalesce($5, suppliers.lead_time_days),
       payment_terms  = case when $11::boolean then excluded.payment_terms  else suppliers.payment_terms end,
       terms_text     = case when $12::boolean then excluded.terms_text     else suppliers.terms_text end,
       notes          = case when $13::boolean then excluded.notes          else suppliers.notes end,
       active         = true,
       updated_at     = now()
     returning (xmax = 0) as created, name`,
    [
      name,
      change.email ?? null,
      change.phone ?? null,
      change.lead_time_days ?? null,
      change.payment_terms ?? null,
      change.terms_text ?? null,
      change.notes ?? null,
      given("email"),
      given("phone"),
      given("payment_terms"),
      given("terms_text"),
      given("notes"),
    ],
  );
  return { created: Boolean(rows[0]?.created), name: String(rows[0]?.name ?? name) };
}
