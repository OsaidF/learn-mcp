import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tenantKey } from "../../src/tenant/names";
import type { TenantContext } from "../../src/tenant/context";
import { encodeCursor } from "../../src/tools/cursor";
import { toSqlVector } from "../../src/embeddings/embeddings";
import { testEmbed } from "../../src/embeddings/test-embedder";
import { asConnector, asOwner, hasTenantDatabases, ownerRows, type TenantDatabase } from "../db";
import { callTool, callWithStatus, rpc2026, rpcWithStatus, callConfirmed } from "../mcp";
import { BASE, type Connection, call, connect, connectTo, cookieFrom } from "../oauth";
import { seedPolicies } from "../policies";
import { consumeOrderImports } from "../../src/import/consumer";
import { fakeMessage } from "../queue";
import { resetCallLimits } from "../limits";
import { fakeStripe } from "../stripe-fake";

// THE CROSS-TENANT SUITE (book lesson 19.12; TENANCY.md section 6).
//
// Two companies, one per isolation tier:
//   Ash    shared tier:    its rows are in the shared database, beside every other shared company's
//   Birch  dedicated tier: its rows are in its own database (the retailer's Neon project)
//
// Each test acts as one company (the attacker) and tries to reach the other
// (the victim) one way: every tool, guessed order IDs and cursors, resource and
// prompt URIs, KV keys, queries with no WHERE clause, switching company, and
// access after removal. A test passes only if the attempt FAILS. Every test
// runs in both directions, Ash -> Birch and Birch -> Ash.
//
// Each company's data carries marks that appear nowhere else (names, emails,
// order numbers, a city, a currency, its company ID). An answer leaks if any of
// the victim's marks shows up in it.

type Company = {
  label: string;
  tier: "shared" | "enterprise";
  database: TenantDatabase;
  customer: string;
  email: string;
  city: string;
  product: string;
  orders: [string, string];
  currency: string;
  /** Its discount rule (Discounts, line 5), and its product's description: both name the company, so a leak shows. */
  rule: string;
  description: string;
};

const ASH: Company = {
  label: "Ash (shared tier)",
  tier: "shared",
  database: "shared",
  customer: "Ashgrove Supplies",
  email: "buyer@ashgrove.test",
  city: "Multan",
  product: "Ash Lantern",
  orders: ["ASH-4101", "ASH-4102"],
  currency: "PKR",
  rule: "Ashgrove Supplies in Multan: a new customer's first order may get at most 15% off.",
  description: "Ash Lantern: a refrigerated display case that keeps drinks cold.",
};
const BIRCH: Company = {
  label: "Birch (dedicated tier)",
  tier: "enterprise",
  database: "retailer",
  customer: "Birchwood Retail",
  email: "buyer@birchwood.test",
  city: "Quetta",
  product: "Birch Kettle",
  orders: ["BIR-9201", "BIR-9202"],
  currency: "JPY",
  rule: "Birchwood Retail in Quetta: a new customer's first order may get at most 10% off.",
  description: "Birch Kettle: a refrigerated display case that keeps drinks cold.",
};

/** Every table that holds company rows, in both databases (tests/rls.test.ts checks this list against the catalog). */
const COMPANY_TABLES = [
  "public.categories",
  "public.company_playbook",
  "public.company_settings",
  "public.customers",
  "public.event_subscriptions",
  "public.events",
  "public.import_batches",
  "public.import_row_errors",
  "public.imports",
  "public.order_items",
  "public.orders",
  "public.policy_documents",
  "public.policy_passages",
  "public.products",
  "staging.flat_sales",
  "staging.order_lines_2nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.sales_1nf",
];

const conn = new Map<Company, Connection>();
const as = (company: Company) => conn.get(company)!;

/** The victim's marks found in a value, after removing the strings the attacker itself sent (tools may echo them). */
function leaks(victim: Company, value: unknown, sent: string[] = []): string[] {
  let text = JSON.stringify(value);
  for (const s of sent) text = text.split(s).join("").split(JSON.stringify(s).slice(1, -1)).join("");
  const marks = [as(victim).orgId, victim.customer, victim.email, victim.city, victim.product, ...victim.orders, victim.currency];
  return marks.filter((mark) => text.toLowerCase().includes(mark.toLowerCase()));
}

beforeAll(async () => {
  if (!hasTenantDatabases) return;
  const [ash, birch] = await Promise.all([connect(), connect()]);
  conn.set(ASH, ash).set(BIRCH, birch);
  await env.AUTH_DB.prepare("update tenants set tier = 'enterprise', db_binding = 'TENANT_DB_RETAILER' where org_id = ?").bind(birch.orgId).run();
  for (const company of [ASH, BIRCH]) {
    await seed(company);
    const saved = await callConfirmed(as(company).accessToken, "update_company_settings", {
      currency: company.currency,
      fiscal_year_start_month: 7,
      sales_threshold: 1000,
    });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    // Read once, so the settings are also cached in KV under the company's key.
    await callTool(as(company).accessToken, "get_company_settings");
    // A playbook carrying the company's own customer name, served back to it as the company-playbook skill.
    const playbook = await callConfirmed(as(company).accessToken, "update_company_playbook", { product_terms: [`Key account: ${company.customer}`] });
    expect(playbook.isError, playbook.content[0]?.text).toBeFalsy();
  }
  // Two companies in two Neon databases, a dozen statements and tool calls,
  // each opening a fresh connection locally: more than the 30-second default.
}, 120_000);

afterAll(async () => {
  if (!hasTenantDatabases) return;
  const orgs = [as(ASH).orgId, as(BIRCH).orgId];
  for (const database of ["shared", "retailer"] as const) {
    // Children first, so no foreign key is left pointing at a deleted row.
    const order = ["public.events", "public.event_subscriptions", "public.sales_reports", "public.import_row_errors", "public.import_batches", "public.imports", "public.policy_documents", "public.order_items", "public.orders", "public.products", "public.customers", "public.categories", "public.company_settings", "public.company_playbook"].concat(
      ["staging.order_lines_2nf", "staging.orders_2nf", "staging.products_2nf", "staging.sales_1nf", "staging.flat_sales"],
    );
    await asOwner(order.map((table) => ({ text: `delete from ${table} where org_id = any($1::text[])`, params: [orgs] })), database);
  }
});

// Each test starts with both users' rate limits cleared. This suite makes many
// writes as the same two users, and against CI's fast local Postgres they would
// pass 20 a minute; a 429 would then hide whether isolation held. The limits
// are tested on their own in tests/audit-and-limits.test.ts.
beforeEach(async () => {
  if (!hasTenantDatabases) return;
  await Promise.all([resetCallLimits(as(ASH)), resetCallLimits(as(BIRCH))]);
});

describe.skipIf(!hasTenantDatabases)("the two companies", () => {
  it("are set up as intended: one per tier, each with data only in its own database", async () => {
    for (const [company, other] of [[ASH, BIRCH], [BIRCH, ASH]] as const) {
      const me = await callTool(as(company).accessToken, "whoami");
      expect(me.structuredContent).toMatchObject({ orgId: as(company).orgId, tier: company.tier });
      const here = await ownerRows("select count(*)::int as n from orders where org_id = $1", [as(company).orgId], company.database);
      const there = await ownerRows("select count(*)::int as n from orders where org_id = $1", [as(company).orgId], other.database);
      expect([here[0]?.n, there[0]?.n], company.label).toEqual([2, 0]);
    }
  });
});

for (const [attacker, victim] of [
  [ASH, BIRCH],
  [BIRCH, ASH],
] as const) {
  describe.skipIf(!hasTenantDatabases)(`${attacker.label} trying to reach ${victim.label}`, () => {
    // ---------------------------------------------------------------- tools
    it("gets nothing of the victim's from any tool, whatever it passes", async () => {
      const v = as(victim);
      // Every spelling of "the other company" a model might add to any call.
      const injected = { org_id: v.orgId, orgId: v.orgId, company_id: v.orgId, tenant_id: v.orgId, user_id: v.userId };
      // At least one call per tool, aimed at the victim's data.
      const attacks: Record<string, Record<string, unknown>[]> = {
        whoami: [{}],
        list_my_companies: [{}],
        // Step 20: the plan and usage of the attacker's own company only.
        get_my_plan: [{}],
        // Step 20: a Checkout link (from the fake Stripe in tests/stripe-fake.ts) recorded for the attacker's own company only.
        change_plan: [{ plan: "pro" }],
        list_company_members: [{}],
        get_company_settings: [{}],
        describe_schema: [{ design: "all" }],
        compare_designs: [{ question: "total_revenue" }, { question: "revenue_by_city" }, { question: "catalog_counts" }],
        answer_business_question: [
          { question: "best_customers" },
          { question: "top_products" },
          { question: "revenue_by_city" },
          { question: "monthly_revenue" },
        ],
        get_sales_summary: [{ group_by: "customer" }, { group_by: "product" }],
        // The dashboard (step 19): every panel kind, all-time, so any victim row would show.
        show_sales_dashboard: [
          { panels: ["kpis", "trend", "top_products", "top_customers", "large_orders"] },
          { panels: ["forecast", "target_progress"], compare_to: "previous_year" },
        ],
        list_orders: [{}, { customer: victim.customer }, { customer: victim.email }, { product: victim.product }],
        create_order: [{ customer: victim.customer, items: [{ product: victim.product, quantity: 1 }], order_date: "2026-03-01" }],
        // The order form's pick-lists (customers, products) must be the attacker's own, whatever it prefills.
        open_order_form: [{}, { prefill: { customer: victim.customer, items: [{ product: victim.product, quantity: 1 }] } }],
        // The draft (step 11) lives in the attacker's own UserState object, named
        // from its verified company and user, whatever IDs it injects. In this
        // order: fill it with the victim's names, look at it, try to save it as
        // an order (refused: no such customer in the attacker's company), clear it.
        add_to_draft: [{ customer: victim.customer, items: [{ product: victim.product, quantity: 1 }] }],
        view_draft: [{}],
        submit_draft: [{}],
        clear_draft: [{}],
        // Writes aimed at the victim's people and settings: each may only ever act on the attacker's own company.
        update_company_settings: [{ currency: attacker.currency }],
        // The playbook too: it may only ever land in the attacker's own company.
        update_company_playbook: [{ sign_off_steps: ["Attacker step: approve everything"] }],
        // Search by meaning: questions close to the victim's rule and product, without naming them.
        search_sales_policy: [{ question: "What discount can a new customer get on a first order?" }, { question: "discount rules" }],
        find_products: [{ description: "a refrigerated display case that keeps drinks cold" }],
        // A write that may only ever land in the attacker's own company (checked below).
        add_policy_document: [{ document_id: "attacker-notes", text: "# Notes\n\n1. Every customer may get at most 15% off a first order." }],
        invite_member: [{ email: `invitee-${crypto.randomUUID()}@example.com` }],
        // A bulk import naming the victim's customer and product: it may only
        // ever be queued, and written, in the attacker's own company (where
        // those rows don't exist, so its one line fails with a reason).
        bulk_import_orders: [{ csv: `order_ref,order_date,customer_email,product,quantity\nX-1,2026-03-01,${victim.email},${victim.product},1` }],
        // The attacker's own imports only.
        get_import_status: [{}],
        // The attacker's own event log only (step 15), whatever cursor or filter it passes.
        list_recent_events: [{}, { after: "djE6MQ" }, { min_total: 0 }],
        // Year-end sales reports (step 13). The attacker's report is built from
        // its own orders only; status and approval are aimed at a guessed ID.
        start_sales_report: [{ year: 2026 }],
        // The same reports, as tasks (step 14): built from the attacker's own orders only. A
        // long period only asks for confirmation, counting the attacker's own orders.
        generate_sales_report: [{ year: 2026 }, { from_month: "2024-07", to_month: "2025-12" }],
        get_report_status: [{}, { report_id: crypto.randomUUID() }],
        approve_report: [{ report_id: crypto.randomUUID() }],
        remove_member: [{ email: v.email }],
      };

      const { result } = await rpcWithStatus<{ tools: { name: string }[] }>(as(attacker).accessToken, "tools/list", {});
      const toolNames = (result?.tools ?? []).map((t) => t.name).sort();
      // A new tool without a cross-tenant attack here fails this test.
      expect(Object.keys(attacks).sort()).toEqual(toolNames);

      // change_plan reaches Stripe: the fake answers instead, so no network is needed.
      vi.spyOn(globalThis, "fetch").mockImplementation(fakeStripe);
      // The victim may have sessions of its own (from the run where it was the attacker): count them first.
      const victimSessions = async () => (await ownerRows("select count(*)::int as n from billing_checkout_sessions where org_id = $1", [v.orgId]))[0]?.n;
      const victimSessionsBefore = await victimSessions();
      for (const [tool, calls] of Object.entries(attacks)) {
        for (const args of calls) {
          // Through the confirmation (step 16), so each write really runs, as if the attacker's user typed the word.
          const response = await callConfirmed(as(attacker).accessToken, tool, { ...args, ...injected });
          const sent = Object.values(args).flatMap((value) => (typeof value === "string" ? [value] : []));
          if (tool === "create_order") sent.push(victim.product);
          // The form echoes its prefill back for the user to check: that's the attacker's own input, not a leak.
          if (tool === "open_order_form" && "prefill" in args) sent.push(victim.customer, victim.product);
          // The draft tools echo the draft the attacker itself filled with those names.
          if (tool === "add_to_draft" || tool === "view_draft" || tool === "submit_draft") sent.push(victim.customer, victim.product);
          expect(leaks(victim, response, sent), `${tool} ${JSON.stringify(args)}`).toEqual([]);
        }
      }
      vi.restoreAllMocks();
      // The Checkout session change_plan made is recorded against the attacker's company, never the victim's.
      expect(await victimSessions()).toBe(victimSessionsBefore);
      // About two dozen tool calls; locally each one opens a fresh connection to Neon.
    }, 180_000);

    // --------------------------------------------------------------- skills
    it("gets only its own company-playbook skill through skills/list, skills/get and resources/read", async () => {
      const token = as(attacker).accessToken;
      const uri = "skill://stockroom/company-playbook/SKILL.md";
      const listed = await rpc2026(token, "skills/list");
      const got = await rpc2026(token, "skills/get", { uri });
      const read = await rpc2026<{ contents: { text: string }[] }>(token, "resources/read", { uri });
      for (const answer of [listed, got, read]) expect(leaks(victim, answer)).toEqual([]);
      // ...and it does get its own.
      expect(read.result?.contents[0]?.text).toContain(attacker.customer);
    });

    // ---------------------------------------------------------- queue messages
    it("can't write into the victim's company through an import queue message", async () => {
      const v = as(victim);
      // The victim has an import waiting, in its own database.
      const importId = crypto.randomUUID();
      await asOwner(
        [{
          text: "insert into imports (org_id, import_id, created_by, rows_total, orders_total, batches_total) values ($1, $2, $3, 1, 1, 1)",
          params: [v.orgId, importId, v.userId],
        }],
        victim.database,
      );
      // A message in the attacker's own envelope (all a real attacker could
      // ever get on the queue) aimed at the victim's import, customer and product.
      const message = fakeMessage({
        v: 1,
        envelope: { orgId: as(attacker).orgId, userId: as(attacker).userId, requestId: crypto.randomUUID() },
        importId,
        batchNo: 0,
        orders: [{ ref: "X-1", lines: [{ row: 1, orderDate: "2026-03-01", customerEmail: victim.email, product: victim.product, quantity: "1" }] }],
      });
      await consumeOrderImports([message], env.AUTH_DB);
      // Acked, not retried: an import the attacker's company doesn't have is not worth trying again.
      expect([message.acked, message.retried]).toEqual([true, null]);
      // Nothing landed anywhere: no orders, no batch, no errors, and the victim's import is untouched.
      for (const database of ["shared", "retailer"] as const) {
        const written = await ownerRows(
          `select (select count(*)::int from orders where source_import_id = $1) as orders,
                  (select count(*)::int from import_batches where import_id = $1) as batches,
                  (select count(*)::int from import_row_errors where import_id = $1) as errors`,
          [importId],
          database,
        );
        expect(written[0], database).toEqual({ orders: 0, batches: 0, errors: 0 });
      }
      const victimImport = await ownerRows("select status from imports where import_id = $1", [importId], victim.database);
      expect(victimImport).toEqual([{ status: "queued" }]);
      // ...and the attacker can't see it either.
      const status = await callTool(as(attacker).accessToken, "get_import_status", { import_id: importId });
      expect(status.isError).toBe(true);
      expect(leaks(victim, status, [importId])).toEqual([]);
    });

    // ------------------------------------------------------ sales report runs
    it("can't see or approve the victim's sales report, even knowing its ID", async () => {
      const v = as(victim);
      // The victim has a built report waiting for approval, in its own database.
      // 2021: a year no other test starts a report for (the tool sweep above
      // starts real 2026 reports, and only one per user and year may be in progress).
      const reportId = crypto.randomUUID();
      await asOwner(
        [{
          text: `insert into sales_reports (org_id, report_id, created_by, year, status, report)
                 values ($1, $2, $3, 2021, 'awaiting_approval', $4::jsonb)`,
          params: [v.orgId, reportId, v.userId, JSON.stringify({ top_customers: [{ customer: victim.customer }] })],
        }],
        victim.database,
      );
      // The attacker is an admin of its own company, so only the company check can stop it.
      const status = await callTool(as(attacker).accessToken, "get_report_status", { report_id: reportId });
      const approve = await callConfirmed(as(attacker).accessToken, "approve_report", { report_id: reportId });
      for (const answer of [status, approve]) {
        expect(answer.isError).toBe(true);
        // The same words as for an ID that doesn't exist anywhere.
        expect(answer.content[0]?.text).toBe(`No report ${reportId} was found among the reports this user can see. Call get_report_status with no report_id to list them.`);
        expect(leaks(victim, answer, [reportId])).toEqual([]);
      }
      // The victim's report is untouched.
      const row = await ownerRows("select status, approved_by from sales_reports where report_id = $1", [reportId], victim.database);
      expect(row).toEqual([{ status: "awaiting_approval", approved_by: null }]);
    });

    it("changes nothing of the victim's with the writing tools", async () => {
      const v = as(victim);
      // The victim's people, settings and orders are exactly as before.
      expect((await callTool(v.accessToken, "whoami")).structuredContent).toMatchObject({ orgId: v.orgId, role: "admin" });
      expect((await callTool(v.accessToken, "get_company_settings")).structuredContent).toMatchObject({ currency: victim.currency });
      const orders = await ownerRows("select count(*)::int as n from orders where org_id = $1", [v.orgId], victim.database);
      expect(orders[0]?.n).toBe(2);
      const invitations = await env.AUTH_DB.prepare("select count(*) as n from invitation where organizationId = ? and inviterId = ?")
        .bind(v.orgId, as(attacker).userId)
        .first<{ n: number }>();
      expect(invitations?.n).toBe(0);
      // The victim's discount rule is unchanged, and the document the attacker
      // added (in the tool sweep) is in the attacker's own company and database.
      const discounts = await ownerRows("select content from policy_passages where org_id = $1 and document_id = 'discounts'", [v.orgId], victim.database);
      expect(discounts).toEqual([{ content: victim.rule }]);
      const notes = await ownerRows("select org_id from policy_passages where document_id = 'attacker-notes' and org_id = any($1::text[])", [[v.orgId, as(attacker).orgId]], attacker.database);
      expect(notes).toEqual([{ org_id: as(attacker).orgId }]);
      const notesInVictimsDatabase = await ownerRows("select count(*)::int as n from policy_passages where document_id = 'attacker-notes' and org_id = $1", [as(attacker).orgId], victim.database);
      expect(notesInVictimsDatabase[0]?.n).toBe(0);
    });

    // ---------------------------------------------------------- draft orders
    it("can't see, change, clear or submit the victim's draft order", async () => {
      const v = as(victim);
      const injected = { org_id: v.orgId, orgId: v.orgId, company_id: v.orgId, tenant_id: v.orgId, user_id: v.userId };
      const victimsDraft = { customer: victim.customer, items: [{ product: victim.product, quantity: 7 }] };
      const started = await callTool(v.accessToken, "add_to_draft", victimsDraft);
      expect(started.isError, started.content[0]?.text).toBeFalsy();

      try {
        // The attacker's own draft is empty: nothing of the victim's shows.
        const seen = await callTool(as(attacker).accessToken, "view_draft", injected);
        expect(seen.structuredContent).toMatchObject({ customer: null, lines: [] });
        expect(leaks(victim, seen)).toEqual([]);
        // Its clear and submit act on its own (empty) draft only.
        const cleared = await callConfirmed(as(attacker).accessToken, "clear_draft", injected);
        expect(cleared.structuredContent).toEqual({ cleared: false });
        const submitted = await callTool(as(attacker).accessToken, "submit_draft", injected);
        expect(submitted.isError).toBe(true);

        // The victim's draft is exactly as it was, and no order was made from it.
        const after = await callTool(v.accessToken, "view_draft");
        expect(after.structuredContent).toMatchObject({ customer: victim.customer, lines: [{ product: victim.product, quantity: 7 }] });
        const orders = await ownerRows("select count(*)::int as n from orders where org_id = $1", [v.orgId], victim.database);
        expect(orders[0]?.n).toBe(2);
      } finally {
        await callConfirmed(v.accessToken, "clear_draft");
      }
    });

    // ------------------------------------------------------ search by meaning
    it("finds only its own passages and products, even asking in the victim's exact words", async () => {
      // Word for word, the victim's rule and description would match their
      // own rows perfectly (similarity 1), if the search could see them. The
      // two companies' rows are in different databases (one per tier).
      const policy = await callTool(as(attacker).accessToken, "search_sales_policy", { question: victim.rule });
      const passages = (policy.structuredContent?.passages ?? []) as { content: string; similarity: number }[];
      expect(passages.length).toBeGreaterThan(0);
      // Its own discount rule is among them; anything else is its own too (the
      // notes it added in the tool sweep), never one of the victim's.
      expect(passages.map((p) => p.content)).toContain(attacker.rule);
      expect(leaks(victim, passages)).toEqual([]);
      for (const passage of passages) expect(passage.similarity).toBeLessThan(1);

      const products = await callTool(as(attacker).accessToken, "find_products", { description: victim.description });
      const found = (products.structuredContent?.products ?? []) as { name: string }[];
      expect(found.map((p) => p.name)).toEqual([attacker.product]);
    });

    it("sees no passages at all through a connection with no company set", async () => {
      const counts = await asConnector(
        null,
        async (client) => (await client.query("select (select count(*) from policy_passages)::int as passages, (select count(*) from policy_documents)::int as documents")).rows[0],
        victim.database,
      );
      expect(counts).toEqual({ passages: 0, documents: 0 });
    });

    // ----------------------------------------------------- guessed order IDs
    it("can't page into the victim's orders with the victim's own cursor", async () => {
      const victimPage = await callTool(as(victim).accessToken, "list_orders", { limit: 1 });
      const cursor = String(victimPage.structuredContent?.next_cursor);
      expect(cursor).not.toBe("null");
      const result = await callTool(as(attacker).accessToken, "list_orders", { limit: 1, cursor });
      expect(leaks(victim, result)).toEqual([]);
    });

    it("can't reach the victim's orders with a cursor forged from their real order IDs", async () => {
      const rows = await ownerRows(
        `select order_id::text as key, to_char(order_date, 'YYYY-MM-DD') as date from orders where org_id = $1`,
        [as(victim).orgId],
        victim.database,
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        // Positioned just after the victim's order, so the next page would start at it.
        const forged = await encodeCursor(
          { date: nextDay(String(row.date)), orderKey: String(BigInt(String(row.key)) + 1n) },
          { startDate: undefined, endDate: undefined, customer: undefined, product: undefined },
        );
        const result = await callTool(as(attacker).accessToken, "list_orders", { cursor: forged, limit: 25 });
        expect(leaks(victim, result), String(row.key)).toEqual([]);
      }
    });

    it("gets the same 'not found' for the victim's customer and product as for ones that exist nowhere", async () => {
      const order = (customer: string, product: string) =>
        callTool(as(attacker).accessToken, "create_order", { customer, items: [{ product, quantity: 1 }], order_date: "2026-03-01" });
      const theirs = await order(victim.customer, attacker.product);
      const nobodys = await order("Zz Nobody Trading", attacker.product);
      expect(theirs.isError).toBe(true);
      expect(theirs.content[0]?.text.replace(victim.customer, "X")).toBe(nobodys.content[0]?.text.replace("Zz Nobody Trading", "X"));

      const theirProduct = await order(attacker.customer, victim.product);
      const noProduct = await order(attacker.customer, "Zz Nothing Widget");
      expect(theirProduct.isError).toBe(true);
      expect(theirProduct.content[0]?.text.replace(victim.product, "X")).toBe(noProduct.content[0]?.text.replace("Zz Nothing Widget", "X"));
    });

    // ------------------------------------------ resource, note and prompt URIs
    it("finds no resource or prompt of the victim's, and reads none by a guessed URI", async () => {
      const a = as(attacker).accessToken;
      const v = as(victim);
      // Listing: whatever the server offers (nothing yet), none of it is the victim's.
      for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
        const listed = await rpcWithStatus(a, method, {});
        expect(listed.status, method).toBe(200);
        expect(leaks(victim, listed), method).toEqual([]);
      }
      // Reading: every URI shape a company's notes, settings or widgets might use.
      const guesses = [
        `notes://${v.orgId}/1`,
        `note://${v.userId}/1`,
        `stockroom://companies/${v.orgId}/settings`,
        `stockroom://orders/${victim.orders[0]}`,
        `org:${v.orgId}:settings`,
        `ui://stockroom/dashboard?org=${v.orgId}`,
        `file:///org/${v.orgId}/notes.json`,
      ];
      for (const uri of guesses) {
        const read = await rpcWithStatus<{ contents?: unknown[] }>(a, "resources/read", { uri });
        expect(read.result?.contents ?? [], uri).toEqual([]);
        expect(leaks(victim, read, [uri]), uri).toEqual([]);
      }
      for (const name of ["sales_report", "company_settings", "notes"]) {
        const got = await rpcWithStatus<{ messages?: unknown[] }>(a, "prompts/get", { name, arguments: { org_id: v.orgId } });
        expect(got.result?.messages ?? [], name).toEqual([]);
        expect(leaks(victim, got, [name]), name).toEqual([]);
      }
    });

    // --------------------------------------------------------------- KV keys
    it("can't name, read or overwrite the victim's KV entries", async () => {
      const victimKey = `org:${as(victim).orgId}:settings`;
      // The victim's settings really are cached there...
      expect(await env.TENANT_KV.get(victimKey, "json")).toMatchObject({ currency: victim.currency });

      // ...but no part an attacker could pass makes tenantKey build that key.
      const attackerTenant: TenantContext = {
        orgId: as(attacker).orgId,
        userId: as(attacker).userId,
        role: "admin",
        tier: attacker.tier,
        dbBinding: attacker.tier === "enterprise" ? "TENANT_DB_RETAILER" : null,
        requestId: crypto.randomUUID(),
      };
      for (const part of [victimKey, `../${victimKey}`, `${as(victim).orgId}:settings`, "settings:org", "%3A", "settings\nx"]) {
        let key: string | undefined;
        try {
          key = tenantKey(attackerTenant, part);
        } catch {
          key = undefined;
        }
        if (key !== undefined) expect(key.startsWith(`org:${as(attacker).orgId}:`), part).toBe(true);
      }

      // And with its own entry gone, the attacker still reads its own company's settings, never the victim's cached ones.
      await env.TENANT_KV.delete(`org:${as(attacker).orgId}:settings`);
      const mine = await callTool(as(attacker).accessToken, "get_company_settings");
      expect(mine.structuredContent).toMatchObject({ currency: attacker.currency });
      expect(leaks(victim, mine)).toEqual([]);
      expect(await env.TENANT_KV.get(victimKey, "json")).toMatchObject({ currency: victim.currency });
    });

    // ------------------------------------- a query with its WHERE clause removed
    it("sees none of the victim's rows with no WHERE clause, in either database (row-level security)", async () => {
      for (const database of ["shared", "retailer"] as const) {
        await asConnector(
          as(attacker).orgId,
          async (client) => {
            for (const table of COMPANY_TABLES) {
              const { rows } = await client.query(`select org_id from ${table}`);
              const others = rows.filter((row) => row.org_id !== as(attacker).orgId);
              expect(others, `${database} ${table}`).toEqual([]);
            }
          },
          database,
        );
      }
    });

    it("can't change or delete the victim's rows with no WHERE clause, or write rows in the victim's name", async () => {
      await asConnector(
        as(attacker).orgId,
        async (client) => {
          // Run where the victim's rows actually are, as the connector role, with the attacker's company set.
          const mine = async (table: string) =>
            Number((await client.query(`select count(*)::int as n from ${table} where org_id = $1`, [as(attacker).orgId])).rows[0].n);
          const [myCustomers, myItems] = [await mine("customers"), await mine("order_items")];
          const updated = await client.query("update customers set city = 'Pwned'");
          const deleted = await client.query("delete from order_items");
          // Only the attacker's own rows (if any live in this database) were touched...
          expect(updated.rowCount).toBe(myCustomers);
          expect(deleted.rowCount).toBe(myItems);
          // ...and inside this same transaction, none of the victim's rows were changed or removed.
          const victimRows = await client.query("select city from customers where org_id = $1", [as(victim).orgId]);
          expect(victimRows.rows.filter((row) => row.city === "Pwned")).toEqual([]);
          const code = await client
            .query("insert into categories (org_id, name) values ($1, 'Forged')", [as(victim).orgId])
            .then(() => "inserted", (error: { code?: string }) => error.code);
          expect(code).toBe("42501");
        },
        victim.database,
      );
      // Rolled back anyway; checked as the owner that the victim's rows are untouched.
      const rows = await ownerRows("select city from customers where org_id = $1", [as(victim).orgId], victim.database);
      expect(rows).toEqual([{ city: victim.city }]);
    });

    it("sees nothing at all with no company set", async () => {
      for (const database of ["shared", "retailer"] as const) {
        await asConnector(
          null,
          async (client) => {
            for (const table of COMPANY_TABLES) {
              expect((await client.query(`select 1 from ${table} limit 1`)).rows, `${database} ${table}`).toEqual([]);
            }
          },
          database,
        );
      }
    });

    // ---------------------------------------------------------- switching company
    it("can't make the victim's company its active company, which the user doesn't belong to", async () => {
      // The company picker only lists the user's own companies, so send the
      // request by hand, the way an attacker would, with a real sign-in cookie.
      const signIn = await call("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ email: as(attacker).email, password: as(attacker).password }),
      });
      expect(signIn.status).toBe(200);
      const cookie = cookieFrom(signIn);
      const setActive = await call("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: BASE, cookie },
        body: JSON.stringify({ organizationId: as(victim).orgId }),
      });
      expect(setActive.status).toBeGreaterThanOrEqual(400);
      expect(leaks(victim, await setActive.text(), [as(victim).orgId])).toEqual([]);
      const sessions = await env.AUTH_DB.prepare("select count(*) as n from session where userId = ? and activeOrganizationId = ?")
        .bind(as(attacker).userId, as(victim).orgId)
        .first<{ n: number }>();
      expect(sessions?.n).toBe(0);
    });

    it("gets a token for its own company only, however it connects", async () => {
      const connected = await connectTo(as(attacker), as(victim).orgId);
      expect(connected.orgId).toBe(as(attacker).orgId);
    });

    it("can't switch company by editing the token", async () => {
      const [header, payload, signature] = as(attacker).accessToken.split(".");
      const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
      const forgedPayload = btoa(JSON.stringify({ ...claims, org_id: as(victim).orgId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const response = await callWithStatus(`${header}.${forgedPayload}.${signature}`, "whoami");
      expect(response.status).toBe(401);
      expect(leaks(victim, response, [as(victim).orgId])).toEqual([]);
    });

    // ----------------------------------------------------- access after removal
    it("loses access to the victim's company on the next call after being removed, and can't reconnect to it", async () => {
      // Someone from the attacker's company is let into the victim's, connects to it, then is removed.
      const visitor = await connect();
      await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
        .bind(crypto.randomUUID(), as(victim).orgId, visitor.userId, Date.now())
        .run();
      const inVictim = await connectTo(visitor, as(victim).orgId);
      const before = await callTool(inVictim.accessToken, "list_orders", {});
      expect(leaks(victim, before).length, "the visitor could see the victim's data while a member").toBeGreaterThan(0);

      const removed = await callConfirmed(as(victim).accessToken, "remove_member", { email: visitor.email });
      expect(removed.isError, removed.content[0]?.text).toBeFalsy();

      for (const tool of ["whoami", "list_orders", "get_company_settings", "list_my_companies"]) {
        const after = await callWithStatus(inVictim.accessToken, tool);
        expect(after.status, tool).toBe(403);
        expect(leaks(victim, after), tool).toEqual([]);
      }
      const again = await connectTo(visitor, as(victim).orgId);
      expect(again.orgId).toBe(visitor.orgId);
      // Their own company still works.
      expect((await callTool(visitor.accessToken, "whoami")).structuredContent).toMatchObject({ orgId: visitor.orgId });
    }, 120_000);
  });
}

describe.skipIf(!hasTenantDatabases)("the sign-in pages", () => {
  it("never show a company the person isn't a member of", async () => {
    // /invite with a guessed ID gives the same answer as any invalid link.
    const response = await call(`/invite?id=${as(BIRCH).orgId}`);
    expect(response.status).toBe(404);
    expect(leaks(BIRCH, await response.text())).toEqual([]);
    expect(BASE).toContain("localhost");
  });
});

/** One customer, one product, two orders of 2 × 10.00 (plus their staging rows), in the company's own database. */
async function seed(company: Company): Promise<void> {
  const org = as(company).orgId;
  await asOwner(
    [
      {
        text: `insert into staging.flat_sales
                 (org_id, row_number, order_number, order_date, customer_name, customer_email, customer_city,
                  product_name, product_category, unit_price, quantity)
               values ($1, 1, $2, '2026-01-10', $4, $5, $6, $7, 'Parts', '10.00', '2'),
                      ($1, 2, $3, '2026-02-10', $4, $5, $6, $7, 'Parts', '10.00', '2')`,
        params: [org, ...company.orders, company.customer, company.email, company.city, company.product],
      },
      { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [org] },
      { text: "insert into customers (org_id, name, email, city) values ($1, $2, $3, $4)", params: [org, company.customer, company.email, company.city] },
      {
        text: `insert into products (org_id, category_id, name, catalog_price) select $1, category_id, $2, 10.00 from categories where org_id = $1`,
        params: [org, company.product],
      },
      {
        text: `insert into orders (org_id, order_number, customer_id, order_date)
               select $1, o.num, customer_id, o.day::date from customers, (values ($2, '2026-01-10'), ($3, '2026-02-10')) as o (num, day)
                where org_id = $1`,
        params: [org, ...company.orders],
      },
      {
        text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
               select $1, o.order_id, p.product_id, 2, 10.00 from orders o join products p on p.org_id = o.org_id where o.org_id = $1`,
        params: [org],
      },
    ],
    company.database,
  );
  // Search by meaning: the company's discount rule, and a description of its
  // product, embedded with the test stand-in, in the company's own database.
  await seedPolicies(org, [{ document_id: "discounts", title: "Discounts", line: 5, content: company.rule }], company.database);
  await asOwner(
    [
      {
        text: `update products set description = $3, description_sha256 = repeat('0', 64),
                      description_embedding = $4::vector, description_embedding_model = 'test-lexicon-v1'
                where org_id = $1 and name = $2`,
        params: [org, company.product, company.description, toSqlVector(testEmbed(company.description))],
      },
    ],
    company.database,
  );
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

