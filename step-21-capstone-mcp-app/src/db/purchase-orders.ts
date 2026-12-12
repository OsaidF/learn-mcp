import type { PoAction, PoStatus, PurchaseOrder } from "../schemas/inventory";
import { hasRole, type Role } from "../tenant/context";
import type { Tx } from "./tenant";

// Purchase orders and their lines (migration 0007), inside the caller's
// company transaction. $1 is the company in every query.
//
// The life of an order:
//   draft --submit--> submitted --approve--> approved --receive--> partially_received --receive--> received
//   draft, submitted or approved (nothing received yet) --cancel--> cancelled

export type PoHeader = {
  poId: string;
  poNumber: string;
  supplierId: string;
  supplier: string;
  status: PoStatus;
  createdBy: string;
  total: number;
};

export async function poHeader(tx: Tx, poNumber: string, lock = false): Promise<PoHeader | null> {
  const [row] = await tx.queryForCompany(
    `select o.po_id, o.po_number, o.supplier_id, s.name as supplier, o.status, o.created_by,
            coalesce((select sum(l.qty_ordered * l.unit_price) from purchase_order_lines l
                       where l.org_id = o.org_id and l.po_id = o.po_id), 0)::float8 as total
       from purchase_orders o join suppliers s on s.org_id = o.org_id and s.supplier_id = o.supplier_id
      where o.org_id = $1 and o.po_number = $2
      ${lock ? "for update of o" : ""}`,
    [poNumber],
  );
  if (!row) return null;
  return {
    poId: String(row.po_id),
    poNumber: String(row.po_number),
    supplierId: String(row.supplier_id),
    supplier: String(row.supplier),
    status: row.status as PoStatus,
    createdBy: String(row.created_by),
    total: Number(row.total),
  };
}

/** What can happen next to an order in this status: shown to the model so it offers only real actions. */
function nextSteps(status: PoStatus): string[] {
  switch (status) {
    case "draft":
      return ["submit_purchase_order (any role) sends it for approval", "cancel_purchase_order (manager or owner)"];
    case "submitted":
      return ["approve_purchase_order (manager or owner) commits the spend", "cancel_purchase_order (manager or owner)"];
    case "approved":
      return ["receive_purchase_order (any role) when goods arrive", "cancel_purchase_order (manager or owner) while nothing is received"];
    case "partially_received":
      return ["receive_purchase_order (any role) for the rest"];
    default:
      return [];
  }
}

/** The buttons the PO card may show this viewer: the same rules the tools enforce, so a button never leads to a refusal. */
function actionsFor(status: PoStatus, role: Role, received: boolean): PoAction[] {
  const manager = hasRole({ role }, "manager");
  const actions: PoAction[] = [];
  if (status === "draft") actions.push("submit");
  if (manager && status === "submitted") actions.push("approve");
  if (manager && (status === "draft" || status === "submitted" || (status === "approved" && !received))) actions.push("cancel");
  if (status === "approved" || status === "partially_received") actions.push("receive");
  return actions;
}

export async function getPurchaseOrder(
  tx: Tx,
  poNumber: string,
  viewer: { userId: string; role: Role },
  currency: string | null,
): Promise<PurchaseOrder | null> {
  const [row] = await tx.queryForCompany(
    `select o.po_id, o.po_number, s.name as supplier, o.status, o.notes, o.created_by,
            to_char(o.expected_date, 'YYYY-MM-DD') as expected_date,
            to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
            to_char(o.approved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as approved_at
       from purchase_orders o join suppliers s on s.org_id = o.org_id and s.supplier_id = o.supplier_id
      where o.org_id = $1 and o.po_number = $2`,
    [poNumber],
  );
  if (!row) return null;
  const lines = await tx.queryForCompany(
    `select l.line_no, p.sku, p.name, l.qty_ordered, l.qty_received, l.unit_price::float8 as unit_price,
            (l.qty_ordered * l.unit_price)::float8 as line_total
       from purchase_order_lines l join products p on p.org_id = l.org_id and p.product_id = l.product_id
      where l.org_id = $1 and l.po_id = $2 order by l.line_no`,
    [row.po_id],
  );
  const status = row.status as PoStatus;
  const mapped = lines.map((l) => ({
    line_no: Number(l.line_no),
    sku: String(l.sku),
    name: String(l.name),
    qty_ordered: Number(l.qty_ordered),
    qty_received: Number(l.qty_received),
    unit_price: Number(l.unit_price),
    line_total: Number(l.line_total),
  }));
  return {
    po_number: String(row.po_number),
    supplier: String(row.supplier),
    status,
    total: Math.round(mapped.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
    currency,
    notes: row.notes === null ? null : String(row.notes),
    expected_date: row.expected_date === null ? null : String(row.expected_date),
    created_at: String(row.created_at),
    created_by_you: row.created_by === viewer.userId,
    approved_at: row.approved_at === null ? null : String(row.approved_at),
    lines: mapped,
    next_steps: nextSteps(status),
    actions: actionsFor(status, viewer.role, mapped.some((l) => l.qty_received > 0)),
  };
}

export async function listPurchaseOrders(tx: Tx, filters: { status?: PoStatus; supplier?: string }, page: number, pageSize: number) {
  const rows = await tx.queryForCompany(
    `select o.po_number, s.name as supplier, o.status,
            (select count(*) from purchase_order_lines l where l.org_id = o.org_id and l.po_id = o.po_id)::int as lines,
            coalesce((select sum(l.qty_ordered * l.unit_price) from purchase_order_lines l
                       where l.org_id = o.org_id and l.po_id = o.po_id), 0)::float8 as total,
            to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
            count(*) over ()::int as full_count
       from purchase_orders o join suppliers s on s.org_id = o.org_id and s.supplier_id = o.supplier_id
      where o.org_id = $1 and ($2::text is null or o.status = $2) and ($3::text is null or lower(s.name) = lower($3))
      order by o.created_at desc, o.po_number desc limit $4 offset $5`,
    [filters.status ?? null, filters.supplier ?? null, pageSize, (page - 1) * pageSize],
  );
  return {
    rows: rows.map((r) => ({
      po_number: String(r.po_number),
      supplier: String(r.supplier),
      status: r.status as PoStatus,
      lines: Number(r.lines),
      total: Number(r.total),
      created_at: String(r.created_at),
    })),
    total: rows.length > 0 ? Number(rows[0]!.full_count) : 0,
  };
}

// --- creating and moving through the life cycle --------------------------------------

export type NewLine = { productId: string; qty: number; unitPrice: number };

/**
 * Creates a draft order with the next number for the company (PO-1001,
 * PO-1002...). The number is max + 1 under a per-company lock, so two drafts
 * created at once never get the same number, and other companies never wait.
 */
export async function createPurchaseOrder(
  tx: Tx,
  order: { supplierId: string; lines: NewLine[]; notes: string | null; expectedDate: string | null; userId: string },
): Promise<string> {
  await tx.queryForCompany("select pg_advisory_xact_lock(hashtext('stockroom:po:' || $1))");
  const [next] = await tx.queryForCompany(
    `select 'PO-' || (coalesce(max(substring(po_number from 4)::bigint), 1000) + 1)::text as po_number
       from purchase_orders where org_id = $1`,
  );
  const poNumber = String(next!.po_number);
  const [created] = await tx.queryForCompany(
    `insert into purchase_orders (org_id, po_number, supplier_id, notes, expected_date, created_by)
     values ($1, $2, $3, $4, $5::date, $6) returning po_id`,
    [poNumber, order.supplierId, order.notes, order.expectedDate, order.userId],
  );
  for (const [i, line] of order.lines.entries()) {
    await tx.queryForCompany(
      `insert into purchase_order_lines (org_id, po_id, line_no, product_id, qty_ordered, unit_price) values ($1, $2, $3, $4, $5, $6)`,
      [created!.po_id, i + 1, line.productId, line.qty, line.unitPrice],
    );
  }
  return poNumber;
}

/** The price to use for a product from a supplier: their price list, else the product's own cost. */
export async function supplierPrices(tx: Tx, supplierId: string, productIds: string[]): Promise<Map<string, { unitPrice: number; minOrderQty: number }>> {
  const rows = await tx.queryForCompany(
    `select product_id, unit_price::float8 as unit_price, min_order_qty from supplier_products
      where org_id = $1 and supplier_id = $2 and product_id = any($3::uuid[])`,
    [supplierId, productIds],
  );
  return new Map(rows.map((r) => [String(r.product_id), { unitPrice: Number(r.unit_price), minOrderQty: Number(r.min_order_qty) }]));
}

export async function setStatus(
  tx: Tx,
  poId: string,
  status: "submitted" | "approved" | "cancelled",
  userId: string,
  reason: string | null = null,
): Promise<void> {
  const by = { submitted: "submitted", approved: "approved", cancelled: "cancelled" }[status];
  await tx.queryForCompany(
    `update purchase_orders
        set status = $3, ${by}_by = $4, ${by}_at = now(), cancel_reason = coalesce($5, cancel_reason), updated_at = now()
      where org_id = $1 and po_id = $2`,
    [poId, status, userId, reason],
  );
}

export async function anythingReceived(tx: Tx, poId: string): Promise<boolean> {
  const [row] = await tx.queryForCompany(`select coalesce(sum(qty_received), 0)::int as n from purchase_order_lines where org_id = $1 and po_id = $2`, [poId]);
  return Number(row?.n ?? 0) > 0;
}

// --- receiving ------------------------------------------------------------------------

export type ReceiptLine = { lineNo: number; productId: string; sku: string; remaining: number };

/** The order's lines by SKU, with what is still to come. Locked, so two receipts can't both take the last units. */
export async function receivableLines(tx: Tx, poId: string): Promise<Map<string, ReceiptLine>> {
  const rows = await tx.queryForCompany(
    `select l.line_no, l.product_id, p.sku, (l.qty_ordered - l.qty_received) as remaining
       from purchase_order_lines l join products p on p.org_id = l.org_id and p.product_id = l.product_id
      where l.org_id = $1 and l.po_id = $2 order by l.line_no for update of l`,
    [poId],
  );
  return new Map(rows.map((r) => [String(r.sku), { lineNo: Number(r.line_no), productId: String(r.product_id), sku: String(r.sku), remaining: Number(r.remaining) }]));
}

/** The movement key for one line of one receipt: the same receipt sent twice records it once. */
export function receiptKey(poNumber: string, receipt: string, lineNo: number): string {
  return `receipt:${poNumber}:${receipt}:${lineNo}`;
}

export async function receiptSeen(tx: Tx, poNumber: string, receipt: string): Promise<boolean> {
  const rows = await tx.queryForCompany(`select 1 from stock_movements where org_id = $1 and idempotency_key like $2 limit 1`, [
    `receipt:${poNumber}:${receipt}:%`,
  ]);
  return rows.length > 0;
}

export async function receiveLine(tx: Tx, poId: string, poNumber: string, receipt: string, line: ReceiptLine, qty: number, userId: string): Promise<void> {
  await tx.queryForCompany(`update purchase_order_lines set qty_received = qty_received + $4 where org_id = $1 and po_id = $2 and line_no = $3`, [
    poId,
    line.lineNo,
    qty,
  ]);
  await tx.queryForCompany(
    `insert into stock_movements (org_id, product_id, qty_delta, reason, po_id, po_line_no, idempotency_key, created_by)
     values ($1, $2, $3, 'receipt', $4, $5, $6, $7)`,
    [line.productId, qty, poId, line.lineNo, receiptKey(poNumber, receipt, line.lineNo), userId],
  );
}

/** After a receipt: received when every line is complete, else partially received. */
export async function settleReceiptStatus(tx: Tx, poId: string): Promise<"received" | "partially_received"> {
  const [row] = await tx.queryForCompany(
    `update purchase_orders o
        set status = case when not exists (select 1 from purchase_order_lines l
                                            where l.org_id = o.org_id and l.po_id = o.po_id and l.qty_received < l.qty_ordered)
                          then 'received' else 'partially_received' end,
            updated_at = now()
      where o.org_id = $1 and o.po_id = $2 returning o.status`,
    [poId],
  );
  return row!.status as "received" | "partially_received";
}

// --- reorder suggestions -----------------------------------------------------------------

/**
 * Active products at or below their reorder point once stock on order is
 * counted, grouped by their preferred supplier. The suggested quantity brings
 * the product back above its reorder point by at least its reorder quantity,
 * rounded up to the supplier's minimum order.
 */
export async function reorderCandidates(tx: Tx, supplier: string | undefined) {
  return tx.queryForCompany(
    `with stock as (
       select p.product_id, p.sku, p.name, p.reorder_point, p.reorder_qty, p.unit_cost, p.preferred_supplier_id,
              l.on_hand,
              coalesce((select sum(pl.qty_ordered - pl.qty_received) from purchase_order_lines pl
                          join purchase_orders o on o.org_id = pl.org_id and o.po_id = pl.po_id
                         where pl.org_id = p.org_id and pl.product_id = p.product_id
                           and o.status in ('draft', 'submitted', 'approved', 'partially_received')), 0)::int as on_order
         from products p join stock_levels l on l.org_id = p.org_id and l.product_id = p.product_id
        where p.org_id = $1 and p.active)
     select st.sku, st.name, st.on_hand, st.on_order, st.reorder_point, st.reorder_qty,
            s.name as supplier, s.lead_time_days,
            coalesce(sp.unit_price, st.unit_cost)::float8 as unit_price, coalesce(sp.min_order_qty, 1) as min_order_qty
       from stock st
       left join suppliers s on s.org_id = $1 and s.supplier_id = st.preferred_supplier_id
       left join supplier_products sp on sp.org_id = $1 and sp.supplier_id = st.preferred_supplier_id and sp.product_id = st.product_id
      where st.on_hand + st.on_order <= st.reorder_point
        and ($2::text is null or lower(s.name) = lower($2))
      order by s.name nulls last, st.sku`,
    [supplier ?? null],
  );
}
