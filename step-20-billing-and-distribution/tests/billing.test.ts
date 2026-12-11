import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { companyUsage } from "../src/billing/company-usage-stub";
import { PLANS } from "../src/billing/plans";
import { consumeOrderImports } from "../src/import/consumer";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callConfirmed, callTool, confirmationAsked } from "./mcp";
import { type Connection, connect, setTestPlan } from "./oauth";
import { fakeMessage } from "./queue";

// The plan check on every tool call (step 20, book lessons 17.9 and 20.15),
// through /mcp the way Claude or ChatGPT calls it: the company's plan decides,
// on the server, whether each call may run, and usage is counted per company
// in its CompanyUsage Durable Object.
//
// view_draft is the call used for counting: it is metered like any look-up
// but reads only the user's own Durable Object, so these run without Neon.
// The tests that need Neon (background work, the plan read from Neon) say so.

const used = async (who: Connection) => (await companyUsage(who).report(Date.now())).used;
/** Uses up all but `left` of the company's calls this month, as earlier calls would have. */
const useAllBut = async (who: Connection, left: number) => {
  const { calls } = await used(who);
  const limit = PLANS.free.limits.calls;
  await companyUsage(who).consume({ calls: limit - calls - left }, Date.now());
};

describe("the plan check on every call", () => {
  it("lets a Free company make its 300 calls, then refuses with what failed, when it resets and the one link that fixes it", async () => {
    const who = await connect({ plan: "free" });
    await useAllBut(who, 1);

    const last = await callTool(who.accessToken, "view_draft");
    expect(last.isError, last.content[0]?.text).toBeFalsy();

    const refused = await callTool(who.accessToken, "view_draft");
    expect(refused.isError).toBe(true);
    const text = refused.content[0]!.text;
    expect(text).toContain("Plan limit reached");
    expect(text).toContain("all 300 tool calls in its Free plan");
    expect(text).toContain("resets on");
    expect(text).toContain("http://localhost:8787/plans");
    expect(text).toContain("change_plan");
    // A tool error the model reads, not an HTTP failure, and the refused call wasn't counted.
    expect((await used(who)).calls).toBe(PLANS.free.limits.calls);
  });

  it("still answers get_my_plan and whoami once everything is used, and never counts them", async () => {
    const who = await connect({ plan: "free" });
    await useAllBut(who, 0);

    const plan = await callTool(who.accessToken, "get_my_plan");
    expect(plan.isError, plan.content[0]?.text).toBeFalsy();
    expect(plan.structuredContent).toMatchObject({
      plan: "free",
      status: "active",
      usage: { calls: { used: 300, limit: 300, remaining: 0 }, import_rows: { limit: 0 } },
      plansPage: "http://localhost:8787/plans",
    });
    expect((await callTool(who.accessToken, "whoami")).isError).toBeFalsy();
    expect((await used(who)).calls).toBe(PLANS.free.limits.calls);
  });

  it("can't be pushed past the limit by 20 calls at once", async () => {
    const who = await connect({ plan: "free" });
    await useAllBut(who, 5);
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(who.accessToken, "view_draft")));
    expect(results.filter((r) => !r.isError)).toHaveLength(5);
    expect(results.filter((r) => r.isError && r.content[0]!.text.startsWith("Plan limit reached"))).toHaveLength(15);
    expect((await used(who)).calls).toBe(PLANS.free.limits.calls);
  });

  it("gives back a call that failed and did nothing", async () => {
    const who = await connect({ plan: "free" });
    const failed = await callTool(who.accessToken, "start_sales_report", { year: 2099 });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toContain("hasn't happened yet");
    expect(await used(who)).toMatchObject({ calls: 0, reports: 0 });
  });

  it("refuses an import on Free, whose plan includes none, before anything is queued", async () => {
    const who = await connect({ plan: "free" });
    const csv = "order_ref,order_date,customer_email,product,quantity\nA-1,2026-01-05,buyer@example.com,Widget,2";
    const refused = await callTool(who.accessToken, "bulk_import_orders", { csv });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("The Free plan doesn't include imported order rows");
    expect(await used(who)).toMatchObject({ calls: 0, import_rows: 0 });
  });

  it("asks before a report that uses a large share of the plan, says how much, and counts nothing until confirmed", async () => {
    const who = await connect({ plan: "pro" });
    const asked = await callTool(who.accessToken, "start_sales_report", { year: 2025 });
    const question = confirmationAsked(asked);
    expect(question, asked.content[0]?.text).not.toBeNull();
    expect(question!.word).toBe("REPORT");
    expect(asked.content[0]!.text).toContain("1 of the 10 sales reports in the Pro plan");
    expect(await used(who)).toMatchObject({ calls: 0, reports: 0 });
  });

  it("holds the company to the plan's member limit", async () => {
    const who = await connect({ plan: "free" });
    const invite = (email: string) => callTool(who.accessToken, "invite_member", { email, role: "member" });
    // Free allows 3 people: the admin, plus two invitations.
    expect((await invite("first@example.com")).isError).toBeFalsy();
    expect((await invite("second@example.com")).isError).toBeFalsy();
    const third = await invite("third@example.com");
    expect(third.isError).toBe(true);
    expect(third.content[0]!.text).toContain("the Free plan allows 3 people");
    // Inviting someone already invited again doesn't take another place.
    expect((await invite("first@example.com")).isError).toBeFalsy();
    // And on a bigger plan the same invitation goes through.
    await setTestPlan(who.orgId, "pro", "active", 1);
    expect((await invite("third@example.com")).isError).toBeFalsy();
  });

  it("counts every member's calls against the one company, and nothing against another company", async () => {
    const a = await connect({ plan: "free" });
    const b = await connect({ plan: "free" });
    await useAllBut(a, 0);
    expect((await callTool(a.accessToken, "view_draft")).isError).toBe(true);
    expect((await callTool(b.accessToken, "view_draft")).isError).toBeFalsy();
    expect((await used(b)).calls).toBe(1);
  });
});

// --- with Neon ------------------------------------------------------------------

const orgs: string[] = [];
afterAll(async () => {
  if (!hasDatabase || orgs.length === 0) return;
  await asOwner(
    ["import_row_errors", "import_batches", "imports", "order_items", "orders", "products", "customers", "categories", "sales_reports"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
  );
});

describe.skipIf(!hasDatabase)("the plan from Neon, and cancellations during background work", () => {
  it("reads a new company's plan from Neon the first time (no row: Free), then only from its Durable Object", async () => {
    const who = await connect({ plan: null });
    orgs.push(who.orgId);
    const plan = await callTool(who.accessToken, "get_my_plan");
    expect(plan.isError, plan.content[0]?.text).toBeFalsy();
    expect(plan.structuredContent).toMatchObject({ plan: "free", status: "active" });

    // A row in Neon now changes nothing until the webhook pushes it: the copy is what's checked.
    await asOwner([{ text: "insert into company_plans (org_id, plan, status, applied_event_created) values ($1, 'team', 'active', 1)", params: [who.orgId] }]);
    expect((await callTool(who.accessToken, "get_my_plan")).structuredContent).toMatchObject({ plan: "free" });
  });

  it("stops a queued import at its next message once the plan is canceled", async () => {
    const who = await connect({ plan: "team" });
    orgs.push(who.orgId);
    await asOwner([
      { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [who.orgId] },
      { text: "insert into customers (org_id, name, email, city) values ($1, 'Harbor Lane Café', 'buyer@harborlane.test', 'Seattle')", params: [who.orgId] },
      { text: "insert into products (org_id, category_id, name, catalog_price) select $1, category_id, 'Widget', 10.00 from categories where org_id = $1", params: [who.orgId] },
    ]);
    const importId = crypto.randomUUID();
    await asOwner([
      {
        text: "insert into imports (org_id, import_id, created_by, rows_total, orders_total, batches_total) values ($1, $2, $3, 2, 2, 2)",
        params: [who.orgId, importId, who.userId],
      },
    ]);
    const startedAt = Date.now() - 1_000;
    const message = (batchNo: number, ref: string) =>
      fakeMessage({
        v: 1,
        envelope: { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() },
        importId,
        batchNo,
        startedAt,
        orders: [{ ref, lines: [{ row: batchNo + 1, orderDate: "2026-01-05", customerEmail: "buyer@harborlane.test", product: "Widget", quantity: "2" }] }],
      });
    const imported = async () => Number((await ownerRows("select count(*)::int as n from orders where source_import_id = $1", [importId]))[0]?.n);

    await consumeOrderImports([message(0, "C-1")], env.AUTH_DB);
    expect(await imported()).toBe(1);

    // Mid-import, Stripe says the subscription ended.
    await setTestPlan(who.orgId, "team", "canceled", 1);

    const second = message(1, "C-2");
    await consumeOrderImports([second], env.AUTH_DB);
    expect([second.acked, second.retried]).toEqual([true, null]);
    expect(await imported()).toBe(1);
    const [record] = await ownerRows("select status, reason from imports where import_id = $1", [importId]);
    expect(record?.status).toBe("refused");
    expect(String(record?.reason)).toContain("plan changed");
  });

  it("doesn't publish a report once the plan is canceled while it waits", async () => {
    const who = await connect({ plan: "team" });
    orgs.push(who.orgId);
    await asOwner([
      { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [who.orgId] },
      { text: "insert into customers (org_id, name, email, city) values ($1, 'Harbor Lane Café', 'buyer@harborlane.test', 'Seattle')", params: [who.orgId] },
      { text: "insert into products (org_id, category_id, name, catalog_price) select $1, category_id, 'Widget', 10.00 from categories where org_id = $1", params: [who.orgId] },
      {
        text: "insert into orders (org_id, order_number, customer_id, order_date) select $1, 'PL-1', min(customer_id), '2025-03-01' from customers where org_id = $1",
        params: [who.orgId],
      },
    ]);
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      // The first publish attempt fails, so its retry runs after the cancellation below.
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish-report" }, new Error("Connection terminated unexpectedly"), 1);
      });
      const started = await callTool(who.accessToken, "start_sales_report", { year: 2025 });
      expect(started.isError, started.content[0]?.text).toBeFalsy();
      const reportId = String(started.structuredContent?.report_id);
      for (let i = 0; i < 60; i++) {
        const [row] = await ownerRows("select status from sales_reports where report_id = $1", [reportId]);
        if (row?.status === "awaiting_approval") break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const approved = await callConfirmed(who.accessToken, "approve_report", { report_id: reportId });
      expect(approved.isError, approved.content[0]?.text).toBeFalsy();
      await setTestPlan(who.orgId, "team", "canceled", 1);

      const [instance] = await introspector.get();
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ outcome: "refused" });
      const [row] = await ownerRows("select status, reason from sales_reports where report_id = $1", [reportId]);
      expect(row?.status).toBe("refused");
      expect(String(row?.reason)).toContain("plan went down");
    } finally {
      await introspector.dispose();
    }
  }, 120_000);
});
