import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleStatements } from "../scripts/lib/samples";
import { consumeImports } from "../src/import/consumer";
import { asOwner, hasDedicated, ownerRows } from "./db";
import { colleague, removeCompanies, sampleCompany } from "./inventory-data";
import { callConfirmed, callTool } from "./mcp";
import { type Connection, connect } from "./oauth";
import { fakeMessage } from "./queue";

// The enterprise-tier extra: Harbor Foods' contract requires its own database.
// The tenants catalog (D1) puts its company on the enterprise tier with the
// TENANT_DB_HARBOR binding, and the tenant router sends every one of its
// queries there: tools, the queue consumer, resources. Nothing else changes:
// the same tools, migrations, connector role and row-level security.
//
// Harbor is checked side by side with a shared-tier company (Northwind), and
// each test looks in BOTH databases, as the owner, to see where rows really
// landed.

type Data = Record<string, unknown>;
const data = (result: { structuredContent?: Data }) => result.structuredContent as Data;
const text = (result: { content: { text: string }[] }) => result.content.map((c) => c.text).join("\n");

/** Company tables, children first (same order as tests/inventory-data.ts). */
const TABLES = ["import_row_errors", "import_batches", "imports", "stock_movements", "purchase_order_lines", "purchase_orders", "supplier_products", "products", "suppliers", "company_settings", "events", "event_subscriptions", "audit_log"];

let harbor: Connection;
let harborManager: Connection;
let northwind: Connection;

const setTier = (orgId: string, tier: "shared" | "enterprise", binding: string | null) =>
  env.AUTH_DB.prepare("update tenants set tier = ?, db_binding = ? where org_id = ?").bind(tier, binding, orgId).run();

beforeAll(async () => {
  if (!hasDedicated) return;
  harbor = await connect();
  await asOwner(sampleStatements(harbor.orgId, "harbor"), "harbor");
  await setTier(harbor.orgId, "enterprise", "TENANT_DB_HARBOR");
  harborManager = await colleague(harbor, "manager");
  northwind = await sampleCompany("northwind");
}, 60_000);

afterAll(async () => {
  if (!hasDedicated) return;
  await asOwner(TABLES.map((t) => ({ text: `delete from ${t} where org_id = $1`, params: [harbor.orgId] })), "harbor");
  await removeCompanies([northwind.orgId, harbor.orgId]);
});

const count = async (database: "shared" | "harbor", table: string, orgId: string) =>
  Number((await ownerRows(`select count(*)::int as n from ${table} where org_id = $1`, [orgId], database))[0]!.n);

describe.skipIf(!hasDedicated)("an enterprise company runs on its own database, with the same tools", () => {
  it("reads its stock from its own database; the shared database holds none of its rows", async () => {
    const stock = data(await callTool(harbor.accessToken, "list_stock", { page_size: 50 }));
    expect((stock.products as Data[]).map((p) => p.sku)).toContain("RICE-BAS-5KG");
    expect(await count("harbor", "products", harbor.orgId)).toBeGreaterThan(0);
    expect(await count("shared", "products", harbor.orgId)).toBe(0);
  });

  it("writes a purchase order there, through draft, submit and approve", async () => {
    const created = await callTool(harbor.accessToken, "create_purchase_order", { supplier: "Indus Dairy Co", lines: [{ sku: "BUTTER-200G", qty: 24 }] });
    expect(created.isError, text(created)).toBeFalsy();
    const po = String(data(created).po_number);
    await callTool(harbor.accessToken, "submit_purchase_order", { po_number: po });
    const approved = await callConfirmed(harborManager.accessToken, "approve_purchase_order", { po_number: po });
    expect(data(approved)).toMatchObject({ status: "approved" });
    expect(await ownerRows("select status from purchase_orders where org_id = $1 and po_number = $2", [harbor.orgId, po], "harbor")).toEqual([{ status: "approved" }]);
    expect(await count("shared", "purchase_orders", harbor.orgId)).toBe(0);
    // Its events are in its own log too.
    expect(await count("harbor", "events", harbor.orgId)).toBeGreaterThan(0);
    expect(await count("shared", "events", harbor.orgId)).toBe(0);
  });

  it("routes background work there too: the import consumer writes a count into Harbor's database", async () => {
    const importId = crypto.randomUUID();
    await asOwner([{ text: "insert into imports (org_id, import_id, kind, created_by, rows_total, batches_total) values ($1, $2, 'stock_count', $3, 1, 1)", params: [harbor.orgId, importId, harborManager.userId] }], "harbor");
    const message = fakeMessage({
      v: 1,
      envelope: { orgId: harbor.orgId, userId: harborManager.userId, requestId: crypto.randomUUID() },
      importId,
      kind: "stock_count",
      batchNo: 0,
      startedAt: Date.now(),
      rows: [{ row: 1, fields: { sku: "SUGAR-1KG", counted: "255" } }],
    });
    await consumeImports([message], env.AUTH_DB);
    expect(message.acked).toBe(true);
    expect(data(await callTool(harbor.accessToken, "get_product", { sku: "SUGAR-1KG" })).on_hand).toBe(255);
    expect(await ownerRows("select status from imports where import_id = $1", [importId], "harbor")).toEqual([{ status: "done" }]);
  });

  it("serves its resources from there, and the shared company's from the shared one", async () => {
    const { rpc2026 } = await import("./mcp");
    const read = async (who: Connection) => (await rpc2026<{ contents: { text: string }[] }>(who.accessToken, "resources/read", { uri: "catalog://products" })).result!.contents[0]!.text;
    const harbors = await read(harbor);
    const northwinds = await read(northwind);
    expect(harbors).toContain("RICE-BAS-5KG");
    expect(harbors).not.toContain("HAMMER-16OZ");
    expect(northwinds).toContain("HAMMER-16OZ");
    expect(northwinds).not.toContain("RICE-BAS-5KG");
  });
});

describe.skipIf(!hasDedicated)("the router never falls back to the shared database", () => {
  it("refuses an enterprise company whose binding isn't configured, and touches neither database", async () => {
    const broken = await sampleCompany("northwind");
    try {
      await setTier(broken.orgId, "enterprise", "TENANT_DB_MISSING");
      const before = await count("shared", "stock_movements", broken.orgId);
      const refused = await callTool(broken.accessToken, "record_stock_movement", { sku: "BOLT-M8-50", qty_delta: -1, reason: "sale", idempotency_key: crypto.randomUUID() });
      expect(refused.isError).toBe(true);
      expect(await count("shared", "stock_movements", broken.orgId)).toBe(before);
      expect(await count("harbor", "stock_movements", broken.orgId)).toBe(0);
    } finally {
      await setTier(broken.orgId, "shared", null);
      await removeCompanies([broken.orgId]);
    }
  });
});

describe.skipIf(!hasDedicated)("the dedicated database is set up exactly like the shared one", () => {
  it("has the same migrations applied", async () => {
    const applied = async (database: "shared" | "harbor") => (await ownerRows("select name, checksum from schema_migrations order by name", [], database)).map((r) => `${r.name}:${r.checksum}`);
    expect(await applied("harbor")).toEqual(await applied("shared"));
  });

  it("forces row-level security on every company table, for a connector role without BYPASSRLS", async () => {
    const tables = async (database: "shared" | "harbor") =>
      (await ownerRows(
        `select c.relname as table, c.relrowsecurity and c.relforcerowsecurity as forced
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind = 'r' and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id')
          order by 1`,
        [],
        database,
      )) as { table: string; forced: boolean }[];
    const dedicated = await tables("harbor");
    expect(dedicated).toEqual(await tables("shared"));
    expect(dedicated.every((t) => t.forced)).toBe(true);
    expect(await ownerRows("select rolbypassrls, rolsuper from pg_roles where rolname = 'stockroom_app'", [], "harbor")).toEqual([{ rolbypassrls: false, rolsuper: false }]);
  });
});
