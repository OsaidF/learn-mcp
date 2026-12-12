import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { consumeImports } from "../src/import/consumer";
import type { ImportMessage, ImportRow } from "../src/import/message";
import { planImport } from "../src/import/plan";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { colleague, removeCompanies, sampleCompany } from "./inventory-data";
import { callConfirmed, callTool, confirmationAsked } from "./mcp";
import { type Connection, connect, setTestPlan } from "./oauth";
import { fakeMessage } from "./queue";

// The Queues extra (step 12): start_import queues a CSV, the Worker's queue
// consumer writes it, get_import_status reports it.
//
// One test goes the whole way through the real (local) queue. The rest hand
// the consumer messages directly, so they can deliver the same message twice,
// change the user's role between two messages, or aim a message at another
// company.

type Data = Record<string, unknown>;
const data = (result: { structuredContent?: Data }) => result.structuredContent as Data;
const text = (result: { content: { text: string }[] }) => result.content.map((c) => c.text).join("\n");

describe("planImport (no database)", () => {
  it("refuses a file with the wrong header, and says which columns it needs", () => {
    const planned = planImport("stock_count", "sku,qty\nBOLT-M8-50,3");
    expect(planned.ok).toBe(false);
    expect(!planned.ok && planned.problem).toMatch(/missing counted; unknown "qty".*sku,counted/);
  });

  it("packs rows into messages of 100, and rejects a repeated SKU with a pointer to the first", () => {
    const rows = Array.from({ length: 250 }, (_, i) => `SKU-${i},${i}`);
    const planned = planImport("stock_count", ["sku,counted", ...rows, "sku-3,9"].join("\n"));
    if (!planned.ok) throw new Error(planned.problem);
    expect(planned.plan.batches.map((b) => b.length)).toEqual([100, 100, 51]);
    expect(planned.plan.batches[2]!.at(-1)).toMatchObject({ row: 251, problem: expect.stringContaining("repeats row 4") });
  });

  it("marks a row with the wrong number of fields, without failing the file", () => {
    const planned = planImport("price_list", "supplier,sku,unit_price\nAtlas Fasteners,BOLT-M8-50,4.10,extra");
    expect(planned.ok && planned.plan.batches[0]![0]!.problem).toBe("has 4 fields but the header has 3");
  });
});

let owner: Connection;
let staff: Connection;
let manager: Connection;
let other: Connection;
const orgs: string[] = [];

beforeAll(async () => {
  if (!hasDatabase) return;
  owner = await sampleCompany("northwind");
  other = await sampleCompany("harbor");
  orgs.push(owner.orgId, other.orgId);
  [staff, manager] = await Promise.all([colleague(owner, "staff"), colleague(owner, "manager")]);
}, 60_000);

afterAll(async () => {
  if (!hasDatabase) return;
  await asOwner(["import_row_errors", "import_batches", "imports"].map((t) => ({ text: `delete from ${t} where org_id = any($1::text[])`, params: [orgs] })));
  await removeCompanies(orgs);
});

const onHand = async (who: Connection, sku: string) => Number(data(await callTool(who.accessToken, "get_product", { sku })).on_hand);

/** An import record, as start_import makes it, for messages handed to the consumer directly. */
async function newImport(who: Connection, kind: ImportMessage["kind"], batches = 1): Promise<string> {
  const importId = crypto.randomUUID();
  await asOwner([
    {
      text: "insert into imports (org_id, import_id, kind, created_by, rows_total, batches_total) values ($1, $2, $3, $4, 1, $5)",
      params: [who.orgId, importId, kind, who.userId, batches],
    },
  ]);
  return importId;
}

function message(who: Connection, importId: string, kind: ImportMessage["kind"], rows: ImportRow[], batchNo = 0): ImportMessage {
  return { v: 1, envelope: { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() }, importId, kind, batchNo, startedAt: Date.now(), rows };
}

const importRow = async (importId: string) => (await ownerRows("select status, reason from imports where import_id = $1", [importId]))[0];

describe.skipIf(!hasDatabase)("start_import and the queue consumer", () => {
  it("imports a stock count in the background, through the real queue, and reports the rows it couldn't", async () => {
    const csv = ["sku,counted,note", "BOLT-M8-50,36,shelf B", "hammer-16oz,3,", "NOPE-1,5,", "LED-A19-9W,-2,", "CABLE-14-2-50,18,"].join("\n");
    const asked = confirmationAsked(await callTool(manager.accessToken, "start_import", { kind: "stock_count", csv, file_name: "count-dec.csv" }));
    expect(asked?.word).toBe("IMPORT");
    const started = await callConfirmed(manager.accessToken, "start_import", { kind: "stock_count", csv, file_name: "count-dec.csv" });
    expect(started.isError, text(started)).toBeFalsy();
    expect(data(started)).toMatchObject({ kind: "stock_count", rows: 5, batches: 1, status: "queued" });
    const importId = String(data(started).import_id);

    let report: Data = {};
    for (let i = 0; i < 60; i++) {
      report = (data(await callTool(manager.accessToken, "get_import_status", { import_id: importId })).imports as Data[])[0]!;
      if (report.finished) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(report).toMatchObject({ status: "done_with_errors", rows_total: 5, rows_imported: 3, rows_failed: 2, batches_done: 1 });
    expect(report.failures).toEqual([
      { row: 3, reason: "No product NOPE-1. Add it with upsert_product first." },
      { row: 4, reason: "counted for LED-A19-9W must be a whole number of 0 or more." },
    ]);
    expect(await onHand(manager, "BOLT-M8-50")).toBe(36);
    expect(await onHand(manager, "HAMMER-16OZ")).toBe(3);
    // The hammer count fell to its reorder point: one stock.low event, as for record_stock_movement.
    const low = await ownerRows("select data->>'sku' as sku from events where org_id = $1 and name = 'stock.low'", [owner.orgId]);
    expect(low).toContainEqual({ sku: "HAMMER-16OZ" });
  }, 60_000);

  it("writes a message delivered twice only once", async () => {
    const importId = await newImport(manager, "stock_count");
    const body = message(manager, importId, "stock_count", [{ row: 1, fields: { sku: "SWITCH-1G", counted: "115" } }]);
    const first = fakeMessage(body);
    const again = fakeMessage(body);
    await consumeImports([first, again], env.AUTH_DB);
    expect(first.acked && again.acked).toBe(true);
    expect(await onHand(manager, "SWITCH-1G")).toBe(115);
    const moves = await ownerRows("select count(*)::int as n from stock_movements where org_id = $1 and idempotency_key like $2", [owner.orgId, `import:${importId}:%`]);
    expect(moves[0]!.n).toBe(1);
    expect(await importRow(importId)).toMatchObject({ status: "done" });
  });

  it("lets staff import a count, but a row beyond the company's threshold needs a manager", async () => {
    const importId = await newImport(staff, "stock_count");
    const before = await onHand(staff, "SCREW-WD-8X1");
    await consumeImports(
      [fakeMessage(message(staff, importId, "stock_count", [{ row: 1, fields: { sku: "SCREW-WD-8X1", counted: String(before - 50) } }, { row: 2, fields: { sku: "ANCHOR-WALL-25", counted: "13" } }]))],
      env.AUTH_DB,
    );
    expect(await onHand(staff, "SCREW-WD-8X1")).toBe(before);
    expect(await onHand(staff, "ANCHOR-WALL-25")).toBe(13);
    const [failed] = await ownerRows("select reason from import_row_errors where import_id = $1", [importId]);
    expect(String(failed!.reason)).toContain("only a manager can import that");
  });

  it("price lists need a manager, at the tool and again in the consumer", async () => {
    const csv = "supplier,sku,unit_price,min_order_qty\natlas fasteners,BOLT-M8-50,4.15,20\nNobody Ltd,BOLT-M8-50,1.00,";
    expect(text(await callTool(staff.accessToken, "start_import", { kind: "price_list", csv }))).toMatch(/^Forbidden \(403\): only a manager or the owner can import a supplier price list/);

    const importId = await newImport(manager, "price_list");
    await consumeImports(
      [fakeMessage(message(manager, importId, "price_list", [{ row: 1, fields: { supplier: "atlas fasteners", sku: "bolt-m8-50", unit_price: "4.15", min_order_qty: "20" } }, { row: 2, fields: { supplier: "Nobody Ltd", sku: "BOLT-M8-50", unit_price: "1.00", min_order_qty: "" } }]))],
      env.AUTH_DB,
    );
    const atlas = data(await callTool(staff.accessToken, "get_product", { sku: "BOLT-M8-50" })).suppliers as Data[];
    expect(atlas).toContainEqual(expect.objectContaining({ name: "Atlas Fasteners", unit_price: 4.15, min_order_qty: 20 }));
    const [failed] = await ownerRows("select reason from import_row_errors where import_id = $1", [importId]);
    // The supplier name came from the file: not repeated in the reason.
    expect(failed!.reason).toBe("No supplier with that name. Add it with upsert_supplier first, then import this row again.");
  });

  it("stops when the manager who started a price list is demoted before the next message", async () => {
    const demoted = await colleague(owner, "manager");
    const importId = await newImport(demoted, "price_list", 2);
    const row = (price: string): ImportRow[] => [{ row: 1, fields: { supplier: "Summit Tools", sku: "HAMMER-16OZ", unit_price: price } }];
    await consumeImports([fakeMessage(message(demoted, importId, "price_list", row("13.90"), 0))], env.AUTH_DB);
    await env.AUTH_DB.prepare("update member set role = 'staff' where userId = ? and organizationId = ?").bind(demoted.userId, owner.orgId).run();
    await consumeImports([fakeMessage(message(demoted, importId, "price_list", row("0.01"), 1))], env.AUTH_DB);

    expect(await importRow(importId)).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer has the role") });
    const summit = (data(await callTool(manager.accessToken, "get_product", { sku: "HAMMER-16OZ" })).suppliers as Data[]).find((s) => s.name === "Summit Tools");
    expect(summit?.unit_price).toBe(13.9);
  });

  it("stops when the staff member who started a stock count is removed before the next message", async () => {
    const leaver = await colleague(owner, "staff");
    const importId = await newImport(leaver, "stock_count", 2);
    const before = await onHand(manager, "ANCHOR-WALL-25");
    const row = (counted: number): ImportRow[] => [{ row: 1, fields: { sku: "ANCHOR-WALL-25", counted: String(counted) } }];
    await consumeImports([fakeMessage(message(leaver, importId, "stock_count", row(before + 1), 0))], env.AUTH_DB);
    expect(await onHand(manager, "ANCHOR-WALL-25")).toBe(before + 1);

    // Removed between the two messages: the second one must write nothing.
    await env.AUTH_DB.prepare("delete from member where userId = ? and organizationId = ?").bind(leaver.userId, owner.orgId).run();
    const second = fakeMessage(message(leaver, importId, "stock_count", row(0), 1));
    await consumeImports([second], env.AUTH_DB);

    expect(second.acked).toBe(true); // refused for good, not retried
    expect(await importRow(importId)).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer a member") });
    expect(await onHand(manager, "ANCHOR-WALL-25")).toBe(before + 1);
  });

  it("retries a passing failure, and after the last try records the rows as failed", async () => {
    const importId = await newImport(manager, "stock_count");
    // A message for an import whose company the router can't reach looks like a database outage.
    const last = fakeMessage(message(manager, importId, "stock_count", [{ row: 1, fields: { sku: "BOLT-M8-50", counted: "1" } }]), 6);
    await env.AUTH_DB.prepare("update tenants set tier = 'enterprise', db_binding = 'TENANT_DB_MISSING' where org_id = ?").bind(owner.orgId).run();
    try {
      await consumeImports([last], env.AUTH_DB);
    } finally {
      await env.AUTH_DB.prepare("update tenants set tier = 'shared', db_binding = null where org_id = ?").bind(owner.orgId).run();
    }
    expect(last.acked).toBe(false);
    expect(last.retried).toEqual({ delaySeconds: 600 });
  });

  it("stops a queued import when the company's plan goes down after it started (step 20)", async () => {
    const shop = await sampleCompany("northwind");
    orgs.push(shop.orgId);
    const importId = await newImport(shop, "stock_count");
    const queued = message(shop, importId, "stock_count", [{ row: 1, fields: { sku: "BOLT-M8-50", counted: "1" } }]);
    queued.startedAt = Date.now() - 1_000;
    // A cancellation lands after the import was queued: Team -> Free, a newer Stripe version.
    await setTestPlan(shop.orgId, "free", "active", 1);
    await consumeImports([fakeMessage(queued)], env.AUTH_DB);
    expect(await importRow(importId)).toMatchObject({ status: "refused", reason: expect.stringContaining("plan changed") });
    expect(await onHand(shop, "BOLT-M8-50")).toBe(40);
  });

  it("says how much of the month's import allowance a large file uses, before anything is queued", async () => {
    const pro = await sampleCompany("northwind");
    orgs.push(pro.orgId);
    await setTestPlan(pro.orgId, "pro");
    const csv = ["sku,counted", ...Array.from({ length: 1_200 }, (_, i) => `SKU-${i},1`)].join("\n");
    const asked = await callTool(pro.accessToken, "start_import", { kind: "stock_count", csv });
    expect(confirmationAsked(asked)).not.toBeNull();
    expect(text(asked)).toMatch(/1,200 of the 10,000 imported rows/);
  });

  it("is refused on the Free plan, which includes no imported rows", async () => {
    const free = await connect({ plan: "free" });
    orgs.push(free.orgId);
    const refused = await callTool(free.accessToken, "start_import", { kind: "stock_count", csv: "sku,counted\nX-1,1" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/imported rows/i);
  });
});

describe.skipIf(!hasDatabase)("imports stay inside their company", () => {
  it("another company can't see an import, or write to it with a message naming its ID", async () => {
    const importId = await newImport(manager, "stock_count");
    const theirs = await callTool(other.accessToken, "get_import_status", { import_id: importId });
    expect(text(theirs)).toContain(`No import ${importId} was found`);
    expect(JSON.stringify(data(await callTool(other.accessToken, "get_import_status")))).not.toContain(importId);
    // A colleague in the same company doesn't see it either: imports are per user.
    expect(text(await callTool(staff.accessToken, "get_import_status", { import_id: importId }))).toContain("was found");

    // Harbor's owner names Northwind's import: Harbor's transaction can't see it, so nothing is written anywhere.
    const before = await onHand(manager, "BOLT-M8-50");
    const forged = fakeMessage(message(other, importId, "stock_count", [{ row: 1, fields: { sku: "BOLT-M8-50", counted: "999" } }]));
    await consumeImports([forged], env.AUTH_DB);
    expect(forged.acked).toBe(true);
    expect(await onHand(manager, "BOLT-M8-50")).toBe(before);
    expect(await importRow(importId)).toMatchObject({ status: "queued" });
    const written = await ownerRows("select count(*)::int as n from import_batches where import_id = $1", [importId]);
    expect(written[0]!.n).toBe(0);
  });
});
