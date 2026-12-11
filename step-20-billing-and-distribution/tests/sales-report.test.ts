import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool, callConfirmed } from "./mcp";
import { type Connection, connect, connectTo } from "./oauth";

// The year-end sales report (step 13): start_sales_report starts a Workflow
// run, get_report_status follows it, approve_report sends the approval event
// its publish step waits for.
//
// The runs are real Workflow instances in the local runtime. Where a test
// needs something that is hard to make happen on cue (a failing page, an
// approval that never comes, a demotion between approval and publish), it
// uses the Workflows test helpers from cloudflare:test to fail a step or time
// out the wait, without changing the Workflow's code.

const orgs: string[] = [];
const YEAR = 2025;
// 230 orders in 2025: with 100 orders a page, the Workflow reads 3 pages.
const ORDERS = 230;
// What those orders add up to (see seed below).
const EXPECTED = {
  orders: ORDERS,
  units: ORDERS * 2 + ORDERS / 2, // 2 widgets on every order, 1 gadget on every even one
  revenue: ORDERS * 20 + (ORDERS / 2) * 25.5, // 7,532.50
  products: 2,
  customers: 2,
};

/** A fresh company (its creator is its admin) with two customers, two products and a year of orders. */
async function company(): Promise<Connection> {
  const who = await connect();
  orgs.push(who.orgId);
  await asOwner([
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [who.orgId] },
    {
      text: `insert into customers (org_id, name, email, city)
             values ($1, 'Alder Foods', 'buyer@alder.test', 'Lahore'), ($1, 'Birch Market', 'buyer@birch.test', 'Karachi')`,
      params: [who.orgId],
    },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, category_id, p.name, p.price from categories, (values ('Widget', 10.00), ('Gadget', 25.50)) as p (name, price)
              where org_id = $1`,
      params: [who.orgId],
    },
    // Order g is on one of 50 dates, a week apart, so several orders share a
    // date and some ties fall across a page boundary: the keyset (date, order
    // ID) must neither skip nor repeat them. Even orders are Alder's.
    {
      text: `insert into orders (org_id, order_number, customer_id, order_date)
             select $1, 'SR-' || g,
                    (select customer_id from customers where org_id = $1 and name = case when g % 2 = 0 then 'Alder Foods' else 'Birch Market' end),
                    date '${YEAR}-01-01' + (g % 50) * 7
               from generate_series(1, ${ORDERS}) as g`,
      params: [who.orgId],
    },
    // One order just before the year and one just after: neither may count.
    {
      text: `insert into orders (org_id, order_number, customer_id, order_date)
             select $1, n, (select min(customer_id) from customers where org_id = $1), d::date
               from (values ('SR-OLD', '${YEAR - 1}-12-31'), ('SR-NEW', '${YEAR + 1}-01-01')) as x (n, d)`,
      params: [who.orgId],
    },
    {
      text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select o.org_id, o.order_id, p.product_id, 2, 10.00
               from orders o join products p on p.org_id = o.org_id and p.name = 'Widget' where o.org_id = $1`,
      params: [who.orgId],
    },
    {
      text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select o.org_id, o.order_id, p.product_id, 1, 25.50
               from orders o join products p on p.org_id = o.org_id and p.name = 'Gadget'
              where o.org_id = $1 and o.order_number ~ '^SR-[0-9]+$' and substring(o.order_number from 4)::int % 2 = 0`,
      params: [who.orgId],
    },
  ]);
  return who;
}

async function start(who: Connection, year = YEAR): Promise<string> {
  const started = await callTool(who.accessToken, "start_sales_report", { year });
  expect(started.isError, started.content[0]?.text).toBeFalsy();
  return String(started.structuredContent?.report_id);
}

/** Polls get_report_status until the report reaches one of `statuses`. */
async function waitFor(who: Connection, reportId: string, statuses: string[]): Promise<Record<string, unknown>> {
  let report: Record<string, unknown> = {};
  for (let i = 0; i < 60; i++) {
    const status = await callTool(who.accessToken, "get_report_status", { report_id: reportId });
    expect(status.isError, status.content[0]?.text).toBeFalsy();
    report = (status.structuredContent?.reports as Record<string, unknown>[])[0]!;
    if (statuses.includes(String(report.status))) return report;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Report ${reportId} never reached ${statuses.join(" or ")}; last seen: ${JSON.stringify(report)}`);
}

const reportRow = async (reportId: string) =>
  (await ownerRows("select status, reason, approved_by, pages_done, report from sales_reports where report_id = $1", [reportId]))[0]!;

const setRole = (who: Connection, orgId: string, role: "admin" | "member") =>
  env.AUTH_DB.prepare("update member set role = ? where organizationId = ? and userId = ?").bind(role, orgId, who.userId).run();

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
    ["sales_reports", "order_items", "orders", "products", "customers", "categories"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
  );
});

describe.skipIf(!hasDatabase)("the sales report Workflow and its tools", () => {
  it("builds the year's report from pages, waits for approval, and publishes it", async () => {
    const reportId = await start(admin);

    const built = await waitFor(admin, reportId, ["awaiting_approval", "failed", "refused"]);
    expect(built).toMatchObject({ status: "awaiting_approval", finished: false, pages_done: 3, started_by_you: true });
    // The engine's own view of the paused run (the exact word may vary by runtime).
    expect(["waiting", "running"]).toContain(built.run_status);
    expect(built.summary).toMatchObject(EXPECTED);
    // The month table agrees with the database, month by month.
    const months = await ownerRows(
      `select to_char(o.order_date, 'YYYY-MM') as month, count(distinct o.order_id)::int as orders,
              round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
         from orders o join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
        where o.org_id = $1 and o.order_date between '${YEAR}-01-01' and '${YEAR}-12-31'
        group by 1 order by 1`,
      [admin.orgId],
    );
    const summaryMonths = (built.summary as { months: { month: string; orders: number; revenue: number }[] }).months;
    for (const m of months) expect(summaryMonths.find((s) => s.month === m.month)).toMatchObject(m);
    expect((built.summary as { top_customers: { customer: string; revenue: number }[] }).top_customers).toEqual([
      { customer: "Alder Foods", orders: 115, revenue: 5232.5 },
      { customer: "Birch Market", orders: 115, revenue: 2300 },
    ]);

    // A member can't see a colleague's report before it is published...
    const hidden = await callTool(member.accessToken, "get_report_status", { report_id: reportId });
    expect(hidden.isError).toBe(true);
    // ...nor approve it.
    const denied = await callConfirmed(member.accessToken, "approve_report", { report_id: reportId });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]?.text).toContain("only company admins");

    const approved = await callConfirmed(admin.accessToken, "approve_report", { report_id: reportId });
    expect(approved.isError, approved.content[0]?.text).toBeFalsy();

    const published = await waitFor(admin, reportId, ["published", "refused", "failed"]);
    expect(published).toMatchObject({ status: "published", finished: true });
    expect(await reportRow(reportId)).toMatchObject({ status: "published", approved_by: admin.userId });
    // Once published, the whole company can read it.
    const seen = await callTool(member.accessToken, "get_report_status", { report_id: reportId });
    expect(seen.isError).toBeFalsy();
    // Approving again changes nothing.
    const again = await callConfirmed(admin.accessToken, "approve_report", { report_id: reportId });
    expect(again.content[0]?.text).toContain("already published");
  }, 120_000);

  it("retries a failed page and still adds up, and expires a report nobody approves", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        // Page 2 fails twice (a database waking up), then works on its third try.
        await m.mockStepError({ name: "read-orders-page-2" }, new Error("Connection terminated unexpectedly"), 2);
        // Nobody approves: the 7-day wait ends at once.
        await m.forceEventTimeout({ name: "wait-for-approval" });
      });
      const reportId = await start(admin);
      const [instance] = await introspector.get();
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ outcome: "expired" });

      const row = await reportRow(reportId);
      expect(row).toMatchObject({ status: "expired", pages_done: 3 });
      expect(String(row.reason)).toContain("No admin approved");
      // The retried page was read once in the end: nothing counted twice.
      expect(row.report).toMatchObject(EXPECTED);
      // An expired report can't be approved.
      const late = await callConfirmed(admin.accessToken, "approve_report", { report_id: reportId });
      expect(late.isError).toBe(true);
      expect(late.content[0]?.text).toContain("expired");
    } finally {
      await introspector.dispose();
    }
  }, 120_000);

  it("does not publish if the approver is demoted between approval and publish", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      // The first publish attempt fails, so the real one runs after the retry
      // delay (10 s): time to demote the approver after they approved.
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish-report" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const reportId = await start(member);
      await waitFor(member, reportId, ["awaiting_approval"]);

      const approved = await callConfirmed(admin.accessToken, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await setRole(admin, admin.orgId, "member");

      const [instance] = await introspector.get();
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ outcome: "refused" });
      const row = await reportRow(reportId);
      expect(row).toMatchObject({ status: "refused", approved_by: null });
      expect(String(row.reason)).toContain("no longer an admin");
    } finally {
      await setRole(admin, admin.orgId, "admin");
      await introspector.dispose();
    }
  }, 120_000);

  it("does not publish if the user who started it is removed before publish", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish-report" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const reportId = await start(member);
      await waitFor(member, reportId, ["awaiting_approval"]);
      const approved = await callConfirmed(admin.accessToken, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await env.AUTH_DB.prepare("delete from member where organizationId = ? and userId = ?").bind(admin.orgId, member.userId).run();

      const [instance] = await introspector.get();
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ outcome: "refused" });
      const row = await reportRow(reportId);
      expect(row.status).toBe("refused");
      expect(String(row.reason)).toContain("no longer a member");
    } finally {
      await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
        .bind(crypto.randomUUID(), admin.orgId, member.userId, Date.now())
        .run();
      await introspector.dispose();
    }
  }, 120_000);

  it("returns the report in progress instead of starting the same one twice", async () => {
    const first = await callTool(admin.accessToken, "start_sales_report", { year: 2023 });
    const second = await callTool(admin.accessToken, "start_sales_report", { year: 2023 });
    expect(second.structuredContent).toMatchObject({ report_id: first.structuredContent?.report_id, already_running: true });
    // A year with no orders still builds: an empty report.
    const built = await waitFor(admin, String(first.structuredContent?.report_id), ["awaiting_approval"]);
    expect(built.summary).toMatchObject({ orders: 0, revenue: 0 });
    // A future year is refused before anything is recorded.
    const future = await callTool(admin.accessToken, "start_sales_report", { year: new Date().getUTCFullYear() + 1 });
    expect(future.isError).toBe(true);
  }, 120_000);

  it("refuses to approve a report that is still being built", async () => {
    // A report recorded but not yet built. Workflows would keep an early
    // approval and deliver it later, so the tool must refuse it now.
    const reportId = crypto.randomUUID();
    await asOwner([
      { text: "insert into sales_reports (org_id, report_id, created_by, year) values ($1, $2, $3, 2022)", params: [admin.orgId, reportId, admin.userId] },
    ]);
    const early = await callConfirmed(admin.accessToken, "approve_report", { report_id: reportId });
    expect(early.isError).toBe(true);
    expect(early.content[0]?.text).toContain("still being built");
    expect((await reportRow(reportId)).status).toBe("queued");
  });
});
