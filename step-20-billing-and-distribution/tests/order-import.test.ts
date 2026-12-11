import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { consumeOrderImports } from "../src/import/consumer";
import type { ImportMessage, ImportOrder } from "../src/import/message";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool, callConfirmed } from "./mcp";
import { type Connection, connect, connectTo } from "./oauth";
import { fakeMessage } from "./queue";

// The bulk import (step 12): bulk_import_orders queues the CSV, the Worker's
// queue consumer writes it, get_import_status reports it.
//
// One test goes the whole way through the real (local) queue. The rest hand
// the consumer messages directly, so they can deliver the same message twice,
// change the user's role between two messages, or make a write fail.

const HEADER = "order_ref,order_date,customer_email,product,quantity";
const orgs: string[] = [];

/** A fresh company (its creator is its admin) with one customer and two products. */
async function company(): Promise<Connection> {
  const who = await connect();
  orgs.push(who.orgId);
  await asOwner([
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [who.orgId] },
    { text: "insert into customers (org_id, name, email, city) values ($1, 'Harbor Lane Café', 'buyer@harborlane.test', 'Seattle')", params: [who.orgId] },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, category_id, p.name, p.price from categories, (values ('Widget', 10.00), ('Gadget', 25.50)) as p (name, price)
              where org_id = $1`,
      params: [who.orgId],
    },
  ]);
  return who;
}

/** An import record, as bulk_import_orders would make it, for messages handed to the consumer directly. */
async function newImport(who: Connection, batches: number): Promise<string> {
  const importId = crypto.randomUUID();
  await asOwner([
    {
      text: "insert into imports (org_id, import_id, created_by, rows_total, orders_total, batches_total) values ($1, $2, $3, $4, $4, $4)",
      params: [who.orgId, importId, who.userId, batches],
    },
  ]);
  return importId;
}

function order(ref: string, row: number, product = "Widget", quantity = "2"): ImportOrder {
  return { ref, lines: [{ row, orderDate: "2026-01-05", customerEmail: "buyer@harborlane.test", product, quantity }] };
}

function message(who: Connection, importId: string, batchNo: number, orders: ImportOrder[]): ImportMessage {
  return { v: 1, envelope: { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() }, importId, batchNo, orders };
}

const importedOrders = async (importId: string) =>
  Number((await ownerRows("select count(*)::int as n from orders where source_import_id = $1", [importId]))[0]?.n);
const importRow = async (importId: string) =>
  (await ownerRows("select status, reason from imports where import_id = $1", [importId]))[0];

let admin: Connection;
let member: Connection;

beforeAll(async () => {
  if (!hasDatabase) return;
  admin = await company();
  // A second user, added to the admin's company as a member, connected to it.
  const other = await connect();
  orgs.push(other.orgId);
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), admin.orgId, other.userId, Date.now())
    .run();
  member = await connectTo(other, admin.orgId);
}, 60_000);

afterAll(async () => {
  if (!hasDatabase) return;
  await asOwner(
    ["import_row_errors", "import_batches", "imports", "order_items", "orders", "products", "customers", "categories"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
  );
});

describe.skipIf(!hasDatabase)("bulk_import_orders and the queue consumer", () => {
  it("imports good lines in the background and reports the bad ones, through the real queue", async () => {
    const csv = [
      HEADER,
      "A-1,2026-01-05,buyer@harborlane.test,Widget,2",
      "A-1,2026-01-05,buyer@harborlane.test,Gadget,1",
      "A-2,2026-01-06,buyer@harborlane.test,Sprocket,1", // no such product
      "A-3,2026-01-07,nobody@example.test,Widget,1", // no such customer
      "A-4,2026-01-08,buyer@harborlane.test,Widget,0", // quantity 0
      "A-5,2026-13-01,buyer@harborlane.test,Widget,1", // no 13th month
      "A-6,2026-01-09,buyer@harborlane.test,Gadget,4",
    ].join("\n");
    const started = await callConfirmed(admin.accessToken, "bulk_import_orders", { csv, file_name: "orders-2025.csv" });
    expect(started.isError, started.content[0]?.text).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ rows: 7, orders: 6, batches: 1, status: "queued" });
    const importId = String(started.structuredContent?.import_id);

    // The tool answered before anything was written; wait for the consumer.
    let report: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) {
      const status = await callTool(admin.accessToken, "get_import_status", { import_id: importId });
      report = (status.structuredContent?.imports as Record<string, unknown>[])[0]!;
      if (report.finished) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    expect(report).toMatchObject({
      status: "done_with_errors",
      finished: true,
      file_name: "orders-2025.csv",
      rows_total: 7,
      rows_imported: 3,
      rows_failed: 4,
      batches_done: 1,
      batches_total: 1,
    });
    const failures = report.failures as { row: number; reason: string }[];
    expect(failures.map((f) => f.row)).toEqual([3, 4, 5, 6]);
    expect(failures[0]!.reason).toContain('No product named "Sprocket"');
    expect(failures[1]!.reason).toContain("No customer named");
    expect(failures[2]!.reason).toContain("quantity");
    expect(failures[3]!.reason).toContain("order_date");

    // Two orders, each with its CSV line and reference, at catalog prices.
    const stored = await ownerRows(
      "select source_ref, source_row, order_number from orders where source_import_id = $1 order by source_row",
      [importId],
    );
    expect(stored.map((o) => [o.source_ref, o.source_row])).toEqual([["A-1", 1], ["A-6", 7]]);
  }, 60_000);

  it("refuses a member, and a header it can't use, before queueing anything", async () => {
    const csv = `${HEADER}\nA-1,2026-01-05,buyer@harborlane.test,Widget,2`;
    const refused = await callConfirmed(member.accessToken, "bulk_import_orders", { csv });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("only company admins can import orders in bulk");

    const badHeader = await callConfirmed(admin.accessToken, "bulk_import_orders", { csv: "ref,qty\nA-1,2" });
    expect(badHeader.isError).toBe(true);
    expect(badHeader.content[0]?.text).toContain("The CSV header is wrong");
  });

  it("writes a message delivered twice, even at the same moment, only once", async () => {
    const importId = await newImport(admin, 1);
    const body = message(admin, importId, 0, [order("D-1", 1), order("D-2", 2, "Gadget", "1")]);
    const [first, second, third] = [fakeMessage(body), fakeMessage(body, 2), fakeMessage(body, 2)];
    await consumeOrderImports([first], env.AUTH_DB);
    await Promise.all([consumeOrderImports([second], env.AUTH_DB), consumeOrderImports([third], env.AUTH_DB)]);
    for (const m of [first, second, third]) expect([m.acked, m.retried]).toEqual([true, null]);
    expect(await importedOrders(importId)).toBe(2);
    expect(await importRow(importId)).toMatchObject({ status: "done" });
  });

  it("lists the first ten failures and sums up the rest by reason", async () => {
    const importId = await newImport(admin, 1);
    // Twelve lines with the same problem (quantity 0), so they share one reason.
    const orders = Array.from({ length: 12 }, (_, i) => order(`F-${i}`, i + 1, "Widget", "0"));
    await consumeOrderImports([fakeMessage(message(admin, importId, 0, orders))], env.AUTH_DB);
    const status = await callTool(admin.accessToken, "get_import_status", { import_id: importId });
    const report = (status.structuredContent?.imports as Record<string, unknown>[])[0]!;
    expect(report).toMatchObject({ status: "done_with_errors", rows_failed: 12, rows_imported: 0 });
    expect(report.failures).toHaveLength(10);
    expect(report.failure_reasons).toEqual([{ reason: 'quantity "0" must be a whole number from 1 to 10,000.', rows: 12 }]);
  });

  it("shows an import only to the user who started it", async () => {
    const importId = await newImport(admin, 1);
    const theirs = await callTool(member.accessToken, "get_import_status", { import_id: importId });
    expect(theirs.isError).toBe(true);
    const listed = await callTool(member.accessToken, "get_import_status");
    expect(listed.structuredContent).toEqual({ imports: [] });
  });

  it("retries a message it can't write for a passing reason, waiting longer each time, and never throws", async () => {
    // A company whose catalog row points at a database binding this Worker
    // doesn't have: every write fails, as if the database were unreachable.
    const broken = await connect();
    await env.AUTH_DB.prepare("update tenants set tier = 'enterprise', db_binding = 'TENANT_DB_MISSING' where org_id = ?").bind(broken.orgId).run();
    const body = message(broken, crypto.randomUUID(), 0, [order("R-1", 1)]);
    const firstTry = fakeMessage(body, 1);
    const lastTry = fakeMessage(body, 6);
    await consumeOrderImports([firstTry, lastTry], env.AUTH_DB);
    expect([firstTry.acked, firstTry.retried]).toEqual([false, { delaySeconds: 30 }]);
    // The last try still calls retry(): Cloudflare then moves it to the dead-letter queue.
    expect([lastTry.acked, lastTry.retried]).toEqual([false, { delaySeconds: 600 }]);
  });

  it("acks a message it can't read, instead of retrying it forever", async () => {
    const junk = fakeMessage({ v: 99, hello: "world" });
    await consumeOrderImports([junk], env.AUTH_DB);
    expect([junk.acked, junk.retried]).toEqual([true, null]);
  });
});

describe.skipIf(!hasDatabase)("authority at run time", () => {
  for (const change of ["removed from the company", "demoted to member"] as const) {
    it(`refuses the rest of an import once its user is ${change}`, async () => {
      const who = await company();
      const importId = await newImport(who, 2);
      const first = fakeMessage(message(who, importId, 0, [order("M-1", 1)]));
      await consumeOrderImports([first], env.AUTH_DB);
      expect(await importedOrders(importId)).toBe(1);

      // Mid-import, the user loses the right to import.
      const sql =
        change === "removed from the company"
          ? "delete from member where userId = ? and organizationId = ?"
          : "update member set role = 'member' where userId = ? and organizationId = ?";
      await env.AUTH_DB.prepare(sql).bind(who.userId, who.orgId).run();

      const second = fakeMessage(message(who, importId, 1, [order("M-2", 2), order("M-3", 3)]));
      await consumeOrderImports([second], env.AUTH_DB);
      // Acked (a refusal won't change on retry), and nothing more was written.
      expect([second.acked, second.retried]).toEqual([true, null]);
      expect(await importedOrders(importId)).toBe(1);
      const record = await importRow(importId);
      expect(record?.status).toBe("refused");
      expect(String(record?.reason)).toContain(change === "removed from the company" ? "no longer a member" : "no longer a company admin");
    });
  }
});
