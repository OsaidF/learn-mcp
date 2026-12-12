import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SAMPLES } from "../../scripts/lib/samples";
import { asConnector, asOwner, hasDatabase, ownerRows } from "../db";
import { callConfirmed, callTool } from "../mcp";
import type { Connection } from "../oauth";
import { removeCompanies, sampleCompany } from "../inventory-data";

// CROSS-TENANT SUITE for the inventory core (AGENTS.md "Proof"). Harbor Foods
// (Acme's company) and Northwind Hardware (Bolt's company), each seeded with
// its own sample. Both have a PO-1001, so "the same name in two companies" is
// tested on purpose, not by luck. Every check uses Bolt's token to look for
// Acme's data and expects none of it, by every route: lists, look-ups by name
// or number, writes aimed at Acme's records, and straight SQL as the
// connector. A leak here fails the step outright.

let acme: Connection; // Harbor Foods
let bolt: Connection; // Northwind Hardware

const harbor = SAMPLES.harbor;
const harborSkus = harbor.products.map((p) => p.sku);
const harborSuppliers = harbor.suppliers.map((s) => s.name);
/**
 * Any of Harbor's SKUs or supplier names appearing in a result is a leak,
 * except the one the caller typed (an error may repeat the caller's own input).
 */
const leaks = (value: unknown, typed?: string) =>
  [...harborSkus, ...harborSuppliers].filter((marker) => marker !== typed && JSON.stringify(value).includes(marker));

beforeAll(async () => {
  if (!hasDatabase) return;
  [acme, bolt] = await Promise.all([sampleCompany("harbor"), sampleCompany("northwind")]);
});

afterAll(async () => {
  if (hasDatabase && acme) await removeCompanies([acme.orgId, bolt.orgId]);
});

describe.skipIf(!hasDatabase)("Bolt's lists hold none of Acme's inventory", () => {
  it.each([
    ["list_stock", { include_archived: true, page_size: 50 }],
    ["list_stock", { query: "rice" }],
    ["list_suppliers", { page_size: 50 }],
    ["list_purchase_orders", { page_size: 50 }],
    ["suggest_reorders", {}],
  ] as const)("%s %j", async (tool, args) => {
    const result = await callTool(bolt.accessToken, tool, args);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(leaks(result)).toEqual([]);
  });

  it("and Acme's lists are still all there (the check above isn't passing by finding nothing)", async () => {
    const stock = await callTool(acme.accessToken, "list_stock", { page_size: 50 });
    expect(stock.structuredContent?.total).toBe(8);
    expect(leaks(stock).length).toBeGreaterThan(0);
  });
});

describe.skipIf(!hasDatabase)("Bolt can't look up Acme's records by name or number", () => {
  it("get_product with Acme's SKU: not found, and no 'did you mean' from Acme's catalog", async () => {
    const result = await callTool(bolt.accessToken, "get_product", { sku: "RICE-BAS-5KG" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain("Did you mean");
    expect(leaks(result, "RICE-BAS-5KG")).toEqual([]);
  });

  it("get_supplier with Acme's supplier name: not found, and no suggestion of it", async () => {
    const result = await callTool(bolt.accessToken, "get_supplier", { name: "Indus Dairy Co" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain("Did you mean");
    expect(leaks(result, "Indus Dairy Co")).toEqual([]);
  });

  it("get_purchase_order PO-1001 gives Bolt its OWN PO-1001; PO-1003 (only Acme has one) isn't found", async () => {
    const own = await callTool(bolt.accessToken, "get_purchase_order", { po_number: "PO-1001" });
    expect(own.structuredContent).toMatchObject({ po_number: "PO-1001", supplier: "Brightline Electrical" });
    expect(leaks(own)).toEqual([]);
    const missing = await callTool(bolt.accessToken, "get_purchase_order", { po_number: "PO-1003" });
    expect(missing.isError).toBe(true);
    expect(leaks(missing)).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)("Bolt can't change Acme's inventory", () => {
  it("approving, cancelling or receiving Acme's PO-1003 finds no such order, and Acme's stays a draft", async () => {
    for (const [tool, args] of [
      ["submit_purchase_order", { po_number: "PO-1003" }],
      ["approve_purchase_order", { po_number: "PO-1003" }],
      ["cancel_purchase_order", { po_number: "PO-1003", reason: "Sabotage" }],
      ["receive_purchase_order", { po_number: "PO-1003", lines: [{ sku: "WRAP-CLING-300M", qty: 1 }], receipt_key: "X-1" }],
    ] as const) {
      const result = await callConfirmed(bolt.accessToken, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]?.text, tool).toContain("no purchase order PO-1003");
    }
    expect(await ownerRows("select status from purchase_orders where org_id = $1 and po_number = 'PO-1003'", [acme.orgId])).toEqual([{ status: "draft" }]);
  });

  it("can't order from Acme's supplier or Acme's products", async () => {
    const supplier = await callTool(bolt.accessToken, "create_purchase_order", { supplier: "Indus Dairy Co", lines: [{ sku: "BOLT-M8-50", qty: 1 }] });
    expect(supplier.isError).toBe(true);
    const product = await callTool(bolt.accessToken, "create_purchase_order", { supplier: "Atlas Fasteners", lines: [{ sku: "MILK-UHT-1L", qty: 1 }] });
    expect(product.content[0]?.text).toContain("Not in the active catalog: MILK-UHT-1L");
  });

  it("can't move Acme's stock", async () => {
    const result = await callTool(bolt.accessToken, "record_stock_movement", { sku: "RICE-BAS-5KG", qty_delta: -100, reason: "sale", idempotency_key: crypto.randomUUID() });
    expect(result.isError).toBe(true);
    expect((await callTool(acme.accessToken, "get_product", { sku: "RICE-BAS-5KG" })).structuredContent).toMatchObject({ on_hand: 150 });
  });

  it("the same SKU or supplier name in Bolt's company is Bolt's own row; Acme's is untouched", async () => {
    const product = await callTool(bolt.accessToken, "upsert_product", { sku: "RICE-BAS-5KG", name: "Bolt's own rice" });
    expect(product.structuredContent).toMatchObject({ name: "Bolt's own rice", on_hand: 0 });
    const supplier = await callTool(bolt.accessToken, "upsert_supplier", { name: "Indus Dairy Co", lead_time_days: 99 });
    expect(supplier.structuredContent).toMatchObject({ lead_time_days: 99, products: 0 });

    expect((await callTool(acme.accessToken, "get_product", { sku: "RICE-BAS-5KG" })).structuredContent).toMatchObject({ name: "Basmati rice 5 kg bag", on_hand: 150 });
    expect((await callTool(acme.accessToken, "get_supplier", { name: "Indus Dairy Co" })).structuredContent).toMatchObject({ lead_time_days: 2 });
  });

  it("events from Bolt's approval go to Bolt's log only", async () => {
    const approved = await callConfirmed(bolt.accessToken, "approve_purchase_order", { po_number: "PO-1002" });
    expect(approved.structuredContent).toMatchObject({ status: "approved" });
    expect(await ownerRows("select org_id from events where name = 'po.approved' and org_id = any($1::text[])", [[acme.orgId, bolt.orgId]])).toEqual([
      { org_id: bolt.orgId },
    ]);
    const acmes = await callTool(acme.accessToken, "list_recent_events");
    expect(JSON.stringify(acmes)).not.toContain("Atlas Fasteners");
  });
});

describe.skipIf(!hasDatabase)("the database enforces it too", () => {
  const TABLES = ["suppliers", "products", "supplier_products", "purchase_orders", "purchase_order_lines", "stock_movements", "stock_levels"];

  it("as the connector with Bolt's company set, none of Acme's rows exist in any inventory table or view", async () => {
    await asConnector(bolt.orgId, async (c) => {
      for (const table of TABLES) {
        expect((await c.query(`select count(*)::int as n from ${table} where org_id = $1`, [acme.orgId])).rows[0].n, table).toBe(0);
      }
      expect((await c.query("update purchase_orders set status = 'cancelled' where org_id = $1", [acme.orgId])).rowCount).toBe(0);
      const forged = await c
        .query("insert into suppliers (org_id, name) values ($1, 'Forged Supplier')", [acme.orgId])
        .then(() => "inserted", (error: { code?: string }) => error.code);
      expect(forged).toBe("42501");
    });
  });

  it("a Bolt row can't point at an Acme row, even when written by the owner (composite foreign keys)", async () => {
    const [acmeSupplier] = await ownerRows("select supplier_id from suppliers where org_id = $1 limit 1", [acme.orgId]);
    const code = await asOwner([
      {
        text: "insert into products (org_id, sku, name, preferred_supplier_id) values ($1, 'CROSS-1', 'Cross link', $2)",
        params: [bolt.orgId, acmeSupplier!.supplier_id],
      },
    ]).then(() => "inserted", (error: { code?: string }) => error.code);
    expect(code).toBe("23503"); // foreign key violation
  });
});
