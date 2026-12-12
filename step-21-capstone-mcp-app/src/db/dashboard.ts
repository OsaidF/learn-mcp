import type { DashboardOutput, DashboardPeriod } from "../schemas/inventory";
import type { Tx } from "./tenant";

// The KPI dashboard's numbers (get_inventory_dashboard), each one query over
// the company's own rows, inside its read transaction. Stock is valued at
// unit cost; "late" means past the order's expected date, or, when it has
// none, past the approval date plus the supplier's lead time.

const DAYS: Record<DashboardPeriod, number> = { "7d": 7, "30d": 30, "90d": 90 };
const LIST_LIMIT = 10;

export async function inventoryDashboard(tx: Tx, period: DashboardPeriod): Promise<Omit<DashboardOutput, "period" | "currency">> {
  const days = DAYS[period];
  const [stock] = await tx.queryForCompany(
    `select coalesce(sum(greatest(l.on_hand, 0) * p.unit_cost), 0)::float8 as stock_value,
            count(*) filter (where l.on_hand <= p.reorder_point)::int as items_low
       from products p join stock_levels l on l.org_id = p.org_id and l.product_id = p.product_id
      where p.org_id = $1 and p.active`,
  );
  const [open] = await tx.queryForCompany(
    `select coalesce(sum((pl.qty_ordered - pl.qty_received) * pl.unit_price), 0)::float8 as open_po_value,
            count(distinct o.po_id)::int as open_pos
       from purchase_orders o join purchase_order_lines pl on pl.org_id = o.org_id and pl.po_id = o.po_id
      where o.org_id = $1 and o.status in ('submitted', 'approved', 'partially_received')`,
  );
  const late = await tx.queryForCompany(
    `select o.po_number, s.name as supplier, due::text as due_date, (current_date - due)::int as days_late
       from purchase_orders o
       join suppliers s on s.org_id = o.org_id and s.supplier_id = o.supplier_id
       cross join lateral (select coalesce(o.expected_date, (o.approved_at + make_interval(days => s.lead_time_days))::date) as due) d
      where o.org_id = $1 and o.status in ('approved', 'partially_received') and due < current_date
      order by days_late desc, o.po_number`,
  );
  const [moved] = await tx.queryForCompany(
    `select coalesce(-sum(qty_delta) filter (where reason = 'sale'), 0)::int as units_sold,
            coalesce(sum(qty_delta) filter (where reason = 'receipt'), 0)::int as units_received
       from stock_movements where org_id = $1 and created_at >= now() - make_interval(days => $2)`,
    [days],
  );
  const low = await tx.queryForCompany(
    `select p.sku, p.name, l.on_hand, p.reorder_point
       from products p join stock_levels l on l.org_id = p.org_id and l.product_id = p.product_id
      where p.org_id = $1 and p.active and l.on_hand <= p.reorder_point
      order by (l.on_hand::float8 / greatest(p.reorder_point, 1)), p.sku limit $2`,
    [LIST_LIMIT],
  );
  const events = await tx.queryForCompany(
    `select name, to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, data
       from events where org_id = $1 and occurred_at >= now() - make_interval(days => $2)
      order by seq desc limit $3`,
    [Math.min(days, 30), LIST_LIMIT],
  );

  return {
    kpis: {
      stock_value: Math.round(Number(stock!.stock_value) * 100) / 100,
      items_low: Number(stock!.items_low),
      open_po_value: Math.round(Number(open!.open_po_value) * 100) / 100,
      open_pos: Number(open!.open_pos),
      late_deliveries: late.length,
      units_sold: Number(moved!.units_sold),
      units_received: Number(moved!.units_received),
    },
    low_items: low.map((r) => ({ sku: String(r.sku), name: String(r.name), on_hand: Number(r.on_hand), reorder_point: Number(r.reorder_point) })),
    late_orders: late.slice(0, LIST_LIMIT).map((r) => ({
      po_number: String(r.po_number),
      supplier: String(r.supplier),
      due_date: String(r.due_date),
      days_late: Number(r.days_late),
    })),
    recent_alerts: events.map((e) => ({ name: String(e.name), at: String(e.at), summary: summarize(String(e.name), e.data as Record<string, unknown>) })),
  };
}

/** One line per event, from its checked payload (src/events/catalog.ts). Names in it are stored text: shown as text only. */
function summarize(name: string, data: Record<string, unknown>): string {
  switch (name) {
    case "stock.low":
      return `${data.sku} ${data.productName}: ${data.onHand} on hand, reorder point ${data.reorderPoint}`;
    case "po.approved":
      return `${data.poNumber} to ${data.supplierName} approved, total ${data.total}${data.currency ? ` ${data.currency}` : ""}`;
    case "delivery.received":
      return `${data.poNumber} from ${data.supplierName}: ${data.complete ? "delivered in full" : "part delivered"}`;
    default:
      return name;
  }
}
