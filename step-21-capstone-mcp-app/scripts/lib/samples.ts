// The two sample companies' inventory data (NOTES.md, "Tenant isolation"):
// Harbor Foods, a food distributor in Karachi, and Northwind Hardware, a
// hardware shop in the US. Two different businesses on purpose: different
// products, suppliers, currencies and order numbers that overlap (both have
// PO-1001), so a leak between them is easy to see.
//
// Used by scripts/seed-samples.ts (npm run db:seed) and by the tests, which
// seed throwaway companies with the same data. sampleStatements only BUILDS
// the SQL: whoever calls it runs the statements as the database owner, in one
// transaction. Every row is matched by its natural key (supplier name, SKU,
// PO number, movement key), so running it twice adds nothing.
//
// No imports, so Node (the script) and the Workers test runtime can both load it.

export type SampleKey = "harbor" | "northwind";

type Supplier = { name: string; email: string; phone: string; leadTimeDays: number; paymentTerms: string; terms: string };
type Product = { sku: string; name: string; unit: string; unitCost: number; reorderPoint: number; reorderQty: number; supplier: string; onHand: number; sold?: number };
type PurchaseOrder = {
  number: string;
  supplier: string;
  status: "draft" | "submitted" | "approved" | "partially_received" | "received";
  daysAgo: number;
  lines: { sku: string; qty: number; unitPrice: number; received?: number }[];
  notes?: string;
};

export type Sample = { companyName: string; currency: string; timezone: string; adjustmentThreshold: number; suppliers: Supplier[]; products: Product[]; orders: PurchaseOrder[] };

export const SAMPLES: Record<SampleKey, Sample> = {
  harbor: {
    companyName: "Harbor Foods",
    currency: "PKR",
    timezone: "Asia/Karachi",
    adjustmentThreshold: 20,
    suppliers: [
      {
        name: "Karachi Grain Traders",
        email: "orders@karachigrain.example",
        phone: "+92 21 3456 7890",
        leadTimeDays: 3,
        paymentTerms: "Net 15",
        terms: "Minimum order PKR 25,000. Deliveries Monday and Thursday. Damaged bags are replaced if reported within 48 hours of delivery.",
      },
      {
        name: "Indus Dairy Co",
        email: "sales@indusdairy.example",
        phone: "+92 42 3111 2233",
        leadTimeDays: 2,
        paymentTerms: "Net 7",
        terms: "Chilled goods only. Orders placed before 2 pm arrive the next working day. No returns on opened cartons.",
      },
      {
        name: "Coastal Packaging",
        email: "hello@coastalpack.example",
        phone: "+92 21 3555 0101",
        leadTimeDays: 10,
        paymentTerms: "Net 30",
        terms: "Free delivery over PKR 50,000. Custom printing needs a 4-week lead time.",
      },
    ],
    products: [
      { sku: "RICE-BAS-5KG", name: "Basmati rice 5 kg bag", unit: "bag", unitCost: 2100, reorderPoint: 40, reorderQty: 120, supplier: "Karachi Grain Traders", onHand: 150, sold: 118 },
      { sku: "FLOUR-ATTA-10KG", name: "Chakki atta 10 kg bag", unit: "bag", unitCost: 1450, reorderPoint: 30, reorderQty: 100, supplier: "Karachi Grain Traders", onHand: 90, sold: 25 },
      { sku: "SUGAR-1KG", name: "White sugar 1 kg", unit: "pack", unitCost: 160, reorderPoint: 100, reorderQty: 300, supplier: "Karachi Grain Traders", onHand: 260, sold: 40 },
      { sku: "MILK-UHT-1L", name: "UHT milk 1 litre", unit: "carton", unitCost: 280, reorderPoint: 80, reorderQty: 240, supplier: "Indus Dairy Co", onHand: 200, sold: 150 },
      { sku: "BUTTER-200G", name: "Salted butter 200 g", unit: "pack", unitCost: 520, reorderPoint: 25, reorderQty: 60, supplier: "Indus Dairy Co", onHand: 70, sold: 12 },
      { sku: "YOGURT-500G", name: "Plain yogurt 500 g", unit: "tub", unitCost: 190, reorderPoint: 30, reorderQty: 90, supplier: "Indus Dairy Co", onHand: 45, sold: 30 },
      { sku: "BOX-CTN-M", name: "Corrugated carton, medium", unit: "each", unitCost: 85, reorderPoint: 200, reorderQty: 500, supplier: "Coastal Packaging", onHand: 600, sold: 120 },
      { sku: "WRAP-CLING-300M", name: "Cling film roll 300 m", unit: "roll", unitCost: 1350, reorderPoint: 5, reorderQty: 12, supplier: "Coastal Packaging", onHand: 4 },
    ],
    orders: [
      {
        number: "PO-1001",
        supplier: "Karachi Grain Traders",
        status: "received",
        daysAgo: 12,
        lines: [
          { sku: "RICE-BAS-5KG", qty: 100, unitPrice: 2050, received: 100 },
          { sku: "SUGAR-1KG", qty: 200, unitPrice: 155, received: 200 },
        ],
      },
      {
        number: "PO-1002",
        supplier: "Indus Dairy Co",
        status: "approved",
        daysAgo: 1,
        lines: [
          { sku: "MILK-UHT-1L", qty: 240, unitPrice: 275 },
          { sku: "YOGURT-500G", qty: 90, unitPrice: 185 },
        ],
        notes: "Deliver to the back gate before 10 am.",
      },
      {
        number: "PO-1003",
        supplier: "Coastal Packaging",
        status: "draft",
        daysAgo: 0,
        lines: [{ sku: "WRAP-CLING-300M", qty: 12, unitPrice: 1300 }],
      },
    ],
  },
  northwind: {
    companyName: "Northwind Hardware",
    currency: "USD",
    timezone: "America/Chicago",
    adjustmentThreshold: 10,
    suppliers: [
      {
        name: "Atlas Fasteners",
        email: "orders@atlasfasteners.example",
        phone: "+1 312 555 0140",
        leadTimeDays: 5,
        paymentTerms: "Net 30",
        terms: "Minimum order $250. Ships within 2 business days. Returns of unopened boxes within 30 days, 10% restocking fee.",
      },
      {
        name: "Brightline Electrical",
        email: "sales@brightline.example",
        phone: "+1 773 555 0199",
        leadTimeDays: 7,
        paymentTerms: "Net 45",
        terms: "Free freight over $500. Defective lamps replaced for 2 years with proof of purchase.",
      },
      {
        name: "Summit Tools",
        email: "trade@summittools.example",
        phone: "+1 630 555 0123",
        leadTimeDays: 14,
        paymentTerms: "Net 30",
        terms: "Trade pricing for orders of 6 or more of one tool. Lifetime warranty on hand tools.",
      },
    ],
    products: [
      { sku: "SCREW-WD-8X1", name: "Wood screws #8 x 1 in, box of 100", unit: "box", unitCost: 6.4, reorderPoint: 20, reorderQty: 60, supplier: "Atlas Fasteners", onHand: 70, sold: 55 },
      { sku: "BOLT-M8-50", name: "Hex bolt M8 x 50, pack of 10", unit: "pack", unitCost: 3.9, reorderPoint: 15, reorderQty: 50, supplier: "Atlas Fasteners", onHand: 40, sold: 8 },
      { sku: "ANCHOR-WALL-25", name: "Drywall anchors, pack of 25", unit: "pack", unitCost: 4.25, reorderPoint: 10, reorderQty: 30, supplier: "Atlas Fasteners", onHand: 12, sold: 4 },
      { sku: "LED-A19-9W", name: "LED bulb A19 9 W, 4-pack", unit: "pack", unitCost: 7.5, reorderPoint: 24, reorderQty: 96, supplier: "Brightline Electrical", onHand: 30, sold: 20 },
      { sku: "CABLE-14-2-50", name: "14/2 electrical cable, 50 ft", unit: "roll", unitCost: 42, reorderPoint: 6, reorderQty: 20, supplier: "Brightline Electrical", onHand: 18, sold: 3 },
      { sku: "SWITCH-1G", name: "Single-gang light switch", unit: "each", unitCost: 2.1, reorderPoint: 30, reorderQty: 100, supplier: "Brightline Electrical", onHand: 120, sold: 15 },
      { sku: "HAMMER-16OZ", name: "Claw hammer 16 oz", unit: "each", unitCost: 14.5, reorderPoint: 4, reorderQty: 12, supplier: "Summit Tools", onHand: 9, sold: 2 },
      { sku: "DRILLBIT-SET-21", name: "21-piece drill bit set", unit: "set", unitCost: 18.75, reorderPoint: 3, reorderQty: 8, supplier: "Summit Tools", onHand: 2 },
    ],
    orders: [
      {
        number: "PO-1001",
        supplier: "Brightline Electrical",
        status: "partially_received",
        daysAgo: 6,
        lines: [
          { sku: "LED-A19-9W", qty: 96, unitPrice: 7.2, received: 48 },
          { sku: "SWITCH-1G", qty: 100, unitPrice: 2.0, received: 100 },
        ],
      },
      {
        number: "PO-1002",
        supplier: "Atlas Fasteners",
        status: "submitted",
        daysAgo: 1,
        lines: [
          { sku: "SCREW-WD-8X1", qty: 60, unitPrice: 6.1 },
          { sku: "ANCHOR-WALL-25", qty: 30, unitPrice: 4.0 },
        ],
        notes: "Please ship together.",
      },
    ],
  },
};

/** The user ID recorded on sample rows: not a real user, and easy to spot. */
export const SAMPLE_USER = "sample-seed";

export type Statement = { text: string; params: unknown[] };

/** The SQL that puts one sample's data into one company. $1 is always the company. */
export function sampleStatements(orgId: string, key: SampleKey): Statement[] {
  const sample = SAMPLES[key];
  const statements: Statement[] = [];
  const add = (text: string, ...params: unknown[]) => statements.push({ text, params: [orgId, ...params] });

  add(
    `insert into company_settings (org_id, currency, timezone, adjustment_threshold, updated_by)
     values ($1, $2, $3, $4, $5) on conflict (org_id) do nothing`,
    sample.currency,
    sample.timezone,
    sample.adjustmentThreshold,
    SAMPLE_USER,
  );

  for (const s of sample.suppliers) {
    add(
      `insert into suppliers (org_id, name, email, phone, lead_time_days, payment_terms, terms_text)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (org_id, lower(name)) do nothing`,
      s.name,
      s.email,
      s.phone,
      s.leadTimeDays,
      s.paymentTerms,
      s.terms,
    );
  }

  for (const p of sample.products) {
    add(
      `insert into products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
       select $1, $2, $3, $4, $5, $6, $7, supplier_id from suppliers where org_id = $1 and name = $8
       on conflict (org_id, sku) do nothing`,
      p.sku,
      p.name,
      p.unit,
      p.unitCost,
      p.reorderPoint,
      p.reorderQty,
      p.supplier,
    );
    add(
      `insert into supplier_products (org_id, supplier_id, product_id, unit_price, min_order_qty)
       select $1, s.supplier_id, p.product_id, $3, 1
         from suppliers s join products p on p.org_id = s.org_id and p.sku = $2
        where s.org_id = $1 and s.name = $4
       on conflict (org_id, supplier_id, product_id) do nothing`,
      p.sku,
      Math.round(p.unitCost * 0.97 * 100) / 100,
      p.supplier,
    );
    // The opening stock count, then what was sold since (so on hand = onHand at the end).
    const received = receivedOf(sample, p.sku);
    const opening = p.onHand + (p.sold ?? 0) - received;
    movement(add, p.sku, opening, "count", `seed:${p.sku}:opening`, "Opening stock count");
    if (p.sold) movement(add, p.sku, -p.sold, "sale", `seed:${p.sku}:sales`, "Sales since the count");
  }

  for (const po of sample.orders) {
    const approved = po.status !== "draft" && po.status !== "submitted";
    add(
      `insert into purchase_orders (org_id, po_number, supplier_id, status, notes, created_by, created_at,
                                    submitted_by, submitted_at, approved_by, approved_at)
       select $1, $2, supplier_id, $3, $4, $5, now() - make_interval(days => $6),
              case when $3 <> 'draft' then $5 end, case when $3 <> 'draft' then now() - make_interval(days => $6) end,
              case when $7 then $5 end, case when $7 then now() - make_interval(days => $6) end
         from suppliers where org_id = $1 and name = $8
       on conflict (org_id, po_number) do nothing`,
      po.number,
      po.status,
      po.notes ?? null,
      SAMPLE_USER,
      po.daysAgo,
      approved,
      po.supplier,
    );
    po.lines.forEach((line, i) => {
      add(
        `insert into purchase_order_lines (org_id, po_id, line_no, product_id, qty_ordered, unit_price, qty_received)
         select $1, o.po_id, $3, p.product_id, $4, $5, $6
           from purchase_orders o join products p on p.org_id = o.org_id and p.sku = $7
          where o.org_id = $1 and o.po_number = $2
         on conflict (org_id, po_id, line_no) do nothing`,
        po.number,
        i + 1,
        line.qty,
        line.unitPrice,
        line.received ?? 0,
        line.sku,
      );
      if (line.received) {
        add(
          `insert into stock_movements (org_id, product_id, qty_delta, reason, po_id, po_line_no, idempotency_key, note, created_by)
           select $1, l.product_id, l.qty_received, 'receipt', l.po_id, l.line_no, $4, null, $5
             from purchase_order_lines l join purchase_orders o on o.org_id = l.org_id and o.po_id = l.po_id
            where l.org_id = $1 and o.po_number = $2 and l.line_no = $3
           on conflict (org_id, idempotency_key) do nothing`,
          po.number,
          i + 1,
          `receipt:${po.number}:seed:${i + 1}`,
          SAMPLE_USER,
        );
      }
    });
  }
  return statements;
}

function receivedOf(sample: Sample, sku: string): number {
  return sample.orders.flatMap((o) => o.lines).filter((l) => l.sku === sku).reduce((sum, l) => sum + (l.received ?? 0), 0);
}

function movement(add: (text: string, ...params: unknown[]) => void, sku: string, qty: number, reason: string, key: string, note: string) {
  if (qty === 0) return;
  add(
    `insert into stock_movements (org_id, product_id, qty_delta, reason, idempotency_key, note, created_by)
     select $1, product_id, $3, $4, $5, $6, $7 from products where org_id = $1 and sku = $2
     on conflict (org_id, idempotency_key) do nothing`,
    sku,
    qty,
    reason,
    key,
    note,
    SAMPLE_USER,
  );
}
