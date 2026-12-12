import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasDatabase, ownerRows } from "./db";
import { callConfirmed, callTool, confirmationAsked } from "./mcp";
import type { Connection } from "./oauth";
import { colleague, removeCompanies, sampleCompany } from "./inventory-data";

// The inventory core through MCP, on a company seeded with the Northwind
// Hardware sample: stock, suppliers, the purchase-order life cycle, the stock
// ledger and the catalog, with the role each step needs.

type Data = Record<string, unknown>;
const data = (result: { structuredContent?: Data }) => result.structuredContent as Data;
const text = (result: { content: { text: string }[] }) => result.content.map((c) => c.text).join("\n");
const onHandOf = async (who: Connection, sku: string) => Number(data(await callTool(who.accessToken, "get_product", { sku })).on_hand);

let owner: Connection;
let staff: Connection;
let manager: Connection;

beforeAll(async () => {
  if (!hasDatabase) return;
  owner = await sampleCompany("northwind");
  [staff, manager] = await Promise.all([colleague(owner, "staff"), colleague(owner, "manager")]);
});

afterAll(async () => {
  if (hasDatabase && owner) await removeCompanies([owner.orgId]);
});

/**
 * New staff and manager logins in the same company, for a group of tests.
 * Each person may make 20 changes a minute (the write rate limit), and against
 * CI's local Postgres one pair would pass that well inside the minute, so
 * each group that writes a lot gets its own pair. The company and its data
 * stay the same.
 */
function freshColleagues() {
  beforeAll(async () => {
    if (!hasDatabase) return;
    [staff, manager] = await Promise.all([colleague(owner, "staff"), colleague(owner, "manager")]);
  });
}

describe.skipIf(!hasDatabase)("reading stock and suppliers", () => {
  it("list_stock shows every product, low ones first, and pages", async () => {
    const all = data(await callTool(staff.accessToken, "list_stock", { page_size: 3 }));
    expect(all).toMatchObject({ total: 8, page: 1, has_more: true });
    expect((all.products as Data[])[0]).toMatchObject({ sku: "DRILLBIT-SET-21", on_hand: 2, reorder_point: 3, low: true });

    const low = data(await callTool(staff.accessToken, "list_stock", { low_only: true }));
    expect((low.products as Data[]).map((p) => p.sku)).toEqual(["DRILLBIT-SET-21"]);
  });

  it("counts units on order from submitted and approved orders, not drafts", async () => {
    const stock = data(await callTool(staff.accessToken, "list_stock", { query: "anchor" }));
    // PO-1002 (submitted) has 30 anchors on it.
    expect((stock.products as Data[])[0]).toMatchObject({ sku: "ANCHOR-WALL-25", on_hand: 12, on_order: 30 });
  });

  it("get_product suggests close SKUs when one isn't found", async () => {
    const missing = await callTool(staff.accessToken, "get_product", { sku: "led-a19" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("Did you mean LED-A19-9W");
  });

  it("get_supplier returns the written terms, and suggests names when one isn't found", async () => {
    const atlas = data(await callTool(staff.accessToken, "get_supplier", { name: "atlas fasteners" }));
    expect(atlas).toMatchObject({ name: "Atlas Fasteners", lead_time_days: 5 });
    expect(String(atlas.terms_text)).toContain("restocking fee");
    const missing = await callTool(staff.accessToken, "get_supplier", { name: "Atlas" });
    expect(text(missing)).toContain('Did you mean "Atlas Fasteners"');
  });

  it("suggest_reorders groups what's low by supplier, rounded to the reorder quantity", async () => {
    const suggested = data(await callTool(staff.accessToken, "suggest_reorders"));
    expect(suggested.suppliers).toEqual([
      expect.objectContaining({ supplier: "Summit Tools", lines: [expect.objectContaining({ sku: "DRILLBIT-SET-21", suggested_qty: 8 })] }),
    ]);
  });
});

describe.skipIf(!hasDatabase)("a purchase order from draft to received", () => {
  let po = "";

  it("staff create a draft, priced from the supplier's list, and submit it", async () => {
    const created = await callTool(staff.accessToken, "create_purchase_order", { supplier: "summit tools", lines: [{ sku: "drillbit-set-21", qty: 8 }] });
    expect(created.isError, text(created)).toBeFalsy();
    po = String(data(created).po_number);
    expect(po).toBe("PO-1003");
    expect(data(created)).toMatchObject({ status: "draft", supplier: "Summit Tools", currency: "USD", lines: [expect.objectContaining({ unit_price: 18.19 })] });

    const submitted = await callTool(staff.accessToken, "submit_purchase_order", { po_number: po });
    expect(data(submitted)).toMatchObject({ status: "submitted" });
    // Again: nothing changes.
    expect(text(await callTool(staff.accessToken, "submit_purchase_order", { po_number: po }))).toContain("already submitted");
  });

  it("staff can't approve; a manager confirms by typing APPROVE", async () => {
    const refused = await callTool(staff.accessToken, "approve_purchase_order", { po_number: po });
    expect(text(refused)).toMatch(/^Forbidden \(403\): only a manager or the owner can approve/);

    const asked = confirmationAsked(await callTool(manager.accessToken, "approve_purchase_order", { po_number: po }));
    expect(asked?.word).toBe("APPROVE");
    const approved = await callConfirmed(manager.accessToken, "approve_purchase_order", { po_number: po });
    expect(data(approved)).toMatchObject({ status: "approved" });
    const events = await ownerRows("select name, data->>'poNumber' as po from events where org_id = $1", [owner.orgId]);
    expect(events).toContainEqual({ name: "po.approved", po });
  });

  it("says plainly when the approver created the order", async () => {
    const draft = String(data(await callTool(manager.accessToken, "create_purchase_order", { supplier: "Summit Tools", lines: [{ sku: "HAMMER-16OZ", qty: 6 }] })).po_number);
    await callTool(manager.accessToken, "submit_purchase_order", { po_number: draft });
    expect(text(await callTool(manager.accessToken, "approve_purchase_order", { po_number: draft }))).toContain("You created this order yourself");
    // Not approved: it only asked.
    expect(data(await callTool(manager.accessToken, "get_purchase_order", { po_number: draft }))).toMatchObject({ status: "submitted" });
  });

  it("receives in parts; the same receipt twice counts once, and too much is refused", async () => {
    const before = await onHandOf(staff, "DRILLBIT-SET-21");
    const first = await callTool(staff.accessToken, "receive_purchase_order", { po_number: po, lines: [{ sku: "DRILLBIT-SET-21", qty: 5 }], receipt_key: "DN-1" });
    expect(data(first)).toMatchObject({ status: "partially_received" });
    const again = await callTool(staff.accessToken, "receive_purchase_order", { po_number: po, lines: [{ sku: "DRILLBIT-SET-21", qty: 5 }], receipt_key: "DN-1" });
    expect(text(again)).toContain("already recorded");
    expect(await onHandOf(staff, "DRILLBIT-SET-21")).toBe(before + 5);

    const tooMuch = await callTool(staff.accessToken, "receive_purchase_order", { po_number: po, lines: [{ sku: "DRILLBIT-SET-21", qty: 4 }], receipt_key: "DN-2" });
    expect(text(tooMuch)).toContain("only 3 still to come");
    const rest = await callTool(staff.accessToken, "receive_purchase_order", { po_number: po, lines: [{ sku: "DRILLBIT-SET-21", qty: 3 }], receipt_key: "DN-2" });
    expect(data(rest)).toMatchObject({ status: "received", next_steps: [] });
    expect(await onHandOf(staff, "DRILLBIT-SET-21")).toBe(before + 8);
  });

  it("can't receive a draft, and can't cancel an order with goods received", async () => {
    expect(text(await callTool(staff.accessToken, "cancel_purchase_order", { po_number: po, reason: "test" }))).toMatch(/^Forbidden/);
    expect(text(await callConfirmed(manager.accessToken, "cancel_purchase_order", { po_number: "PO-1001", reason: "Changed our mind" }))).toContain("can't be cancelled");
  });

  it("a manager cancels a draft, with a reason, after confirming", async () => {
    const draft = String(data(await callTool(staff.accessToken, "create_purchase_order", { supplier: "Atlas Fasteners", lines: [{ sku: "BOLT-M8-50", qty: 50 }] })).po_number);
    const notYet = await callTool(staff.accessToken, "receive_purchase_order", { po_number: draft, lines: [{ sku: "BOLT-M8-50", qty: 1 }], receipt_key: "DN-9" });
    expect(text(notYet)).toContain("is draft");
    const cancelled = await callConfirmed(manager.accessToken, "cancel_purchase_order", { po_number: draft, reason: "Ordered by mistake" });
    expect(data(cancelled)).toMatchObject({ status: "cancelled" });
    expect(await ownerRows("select cancel_reason from purchase_orders where org_id = $1 and po_number = $2", [owner.orgId, draft])).toEqual([
      { cancel_reason: "Ordered by mistake" },
    ]);
  });

  it("refuses an unknown supplier or SKU, and creates nothing", async () => {
    const count = async () => (await ownerRows("select count(*)::int as n from purchase_orders where org_id = $1", [owner.orgId]))[0]!.n;
    const before = await count();
    expect(text(await callTool(staff.accessToken, "create_purchase_order", { supplier: "Atlas", lines: [{ sku: "BOLT-M8-50", qty: 1 }] }))).toContain("Did you mean");
    expect(text(await callTool(staff.accessToken, "create_purchase_order", { supplier: "Atlas Fasteners", lines: [{ sku: "NOPE-1", qty: 1 }] }))).toContain("NOPE-1");
    expect(await count()).toBe(before);
  });
});

describe.skipIf(!hasDatabase)("the stock ledger", () => {
  freshColleagues();

  it("records a sale once per key, and refuses the key for a different movement", async () => {
    const key = crypto.randomUUID();
    const sale = { sku: "SWITCH-1G", qty_delta: -2, reason: "sale", idempotency_key: key };
    const first = data(await callTool(staff.accessToken, "record_stock_movement", sale));
    expect(first).toMatchObject({ on_hand: 118, already_recorded: false });
    expect(data(await callTool(staff.accessToken, "record_stock_movement", sale))).toMatchObject({ on_hand: 118, already_recorded: true });
    expect(text(await callTool(staff.accessToken, "record_stock_movement", { ...sale, qty_delta: -3 }))).toContain("already used for a different movement");
  });

  it("checks the direction of sales and returns, and never goes below zero", async () => {
    const move = (qty_delta: number, reason: string) =>
      callTool(staff.accessToken, "record_stock_movement", { sku: "CABLE-14-2-50", qty_delta, reason, idempotency_key: crypto.randomUUID() });
    expect(text(await move(2, "sale"))).toContain("must be negative");
    expect(text(await move(-2, "return"))).toContain("must be positive");
    expect(text(await move(-999, "sale"))).toContain("would leave negative stock");
  });

  it("lets staff adjust up to the company's threshold, and needs a manager above it", async () => {
    const adjust = (who: Connection, qty_delta: number) =>
      callTool(who.accessToken, "record_stock_movement", { sku: "BOLT-M8-50", qty_delta, reason: "adjustment", note: "Damaged packs", idempotency_key: crypto.randomUUID() });
    expect((await adjust(staff, -10)).isError).toBeFalsy();
    expect(text(await adjust(staff, -11))).toMatch(/^Forbidden \(403\): only a manager or the owner can make an adjustment of more than 10 units/);
    expect((await adjust(manager, -11)).isError).toBeFalsy();
  });

  it("records a stock.low event when stock falls to the reorder point", async () => {
    const low = data(await callTool(staff.accessToken, "record_stock_movement", { sku: "HAMMER-16OZ", qty_delta: -5, reason: "sale", idempotency_key: crypto.randomUUID() }));
    expect(low).toMatchObject({ on_hand: 4, reorder_point: 4, low: true });
    const events = await ownerRows("select data->>'sku' as sku from events where org_id = $1 and name = 'stock.low'", [owner.orgId]);
    expect(events).toEqual([{ sku: "HAMMER-16OZ" }]);
  });
});

describe.skipIf(!hasDatabase)("the catalog", () => {
  freshColleagues();

  it("only managers change products and suppliers", async () => {
    expect(text(await callTool(staff.accessToken, "upsert_product", { sku: "NEW-1", name: "New thing" }))).toMatch(/^Forbidden/);
    expect(text(await callTool(staff.accessToken, "upsert_supplier", { name: "New Supplier" }))).toMatch(/^Forbidden/);
    expect(text(await callTool(staff.accessToken, "archive_product", { sku: "BOLT-M8-50" }))).toMatch(/^Forbidden/);
  });

  it("adds a supplier and a product with that supplier's price, and changes only the fields given", async () => {
    const supplier = await callTool(manager.accessToken, "upsert_supplier", { name: "Prairie Paints", lead_time_days: 4, terms_text: "Returns of unopened tins within 14 days." });
    expect(data(supplier)).toMatchObject({ name: "Prairie Paints", lead_time_days: 4 });

    expect(text(await callTool(manager.accessToken, "upsert_product", { sku: "PAINT-WHITE-1G" }))).toContain("needs a name");
    const added = await callTool(manager.accessToken, "upsert_product", {
      sku: "paint-white-1g",
      name: "Interior paint, white, 1 gallon",
      unit: "can",
      reorder_point: 6,
      reorder_qty: 12,
      preferred_supplier: "prairie paints",
      supplier_price: 21.5,
    });
    expect(data(added)).toMatchObject({ sku: "PAINT-WHITE-1G", on_hand: 0, low: true, preferred_supplier: "Prairie Paints", suppliers: [expect.objectContaining({ unit_price: 21.5 })] });

    const changed = await callTool(manager.accessToken, "upsert_product", { sku: "PAINT-WHITE-1G", reorder_point: 4 });
    expect(data(changed)).toMatchObject({ name: "Interior paint, white, 1 gallon", reorder_point: 4, reorder_qty: 12 });
  });

  it("archives a product after confirmation: it leaves the stock list and can't be ordered", async () => {
    const asked = confirmationAsked(await callTool(manager.accessToken, "archive_product", { sku: "PAINT-WHITE-1G" }));
    expect(asked?.word).toBe("ARCHIVE");
    expect(data(await callConfirmed(manager.accessToken, "archive_product", { sku: "PAINT-WHITE-1G" }))).toEqual({ sku: "PAINT-WHITE-1G", archived: true });
    const listed = data(await callTool(staff.accessToken, "list_stock", { query: "paint" }));
    expect(listed.total).toBe(0);
    const order = await callTool(staff.accessToken, "create_purchase_order", { supplier: "Prairie Paints", lines: [{ sku: "PAINT-WHITE-1G", qty: 1 }] });
    expect(text(order)).toContain("Not in the active catalog");
  });
});

describe.skipIf(!hasDatabase)("the screens' data", () => {
  freshColleagues();

  it("the PO card offers each person only the actions their role allows now", async () => {
    const po = String(data(await callTool(staff.accessToken, "create_purchase_order", { supplier: "Atlas Fasteners", lines: [{ sku: "BOLT-M8-50", qty: 10 }] })).po_number);
    expect(data(await callTool(staff.accessToken, "get_purchase_order", { po_number: po })).actions).toEqual(["submit"]);
    expect(data(await callTool(manager.accessToken, "get_purchase_order", { po_number: po })).actions).toEqual(["submit", "cancel"]);
    await callTool(staff.accessToken, "submit_purchase_order", { po_number: po });
    expect(data(await callTool(staff.accessToken, "get_purchase_order", { po_number: po })).actions).toEqual([]);
    expect(data(await callTool(manager.accessToken, "get_purchase_order", { po_number: po })).actions).toEqual(["approve", "cancel"]);
    // Partly received: anyone receives the rest; nobody can cancel it any more.
    expect(data(await callTool(manager.accessToken, "get_purchase_order", { po_number: "PO-1001" })).actions).toEqual(["receive"]);
  });

  it("the dashboard is for managers, and adds up the company's own numbers", async () => {
    expect(text(await callTool(staff.accessToken, "get_inventory_dashboard"))).toMatch(/^Forbidden \(403\): only a manager or the owner can see the inventory dashboard/);
    const dashboard = data(await callTool(manager.accessToken, "get_inventory_dashboard", { period: "7d" }));
    expect(dashboard).toMatchObject({ period: "7d", currency: "USD" });
    const kpis = dashboard.kpis as Data;
    const [expected] = await ownerRows(
      `select coalesce(sum(greatest(l.on_hand, 0) * p.unit_cost), 0)::float8 as stock_value,
              count(*) filter (where l.on_hand <= p.reorder_point)::int as items_low
         from products p join stock_levels l using (org_id, product_id) where p.org_id = $1 and p.active`,
      [owner.orgId],
    );
    expect(kpis.stock_value).toBeCloseTo(Number(expected!.stock_value), 2);
    expect(kpis.items_low).toBe(expected!.items_low);
    expect((dashboard.low_items as Data[]).map((i) => i.sku)).toContain("HAMMER-16OZ");
    expect((dashboard.recent_alerts as Data[]).map((a) => a.name)).toEqual(expect.arrayContaining(["stock.low", "po.approved"]));
  });
});
