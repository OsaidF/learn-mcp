import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardOutput, DashboardPanel } from "../src/schemas/dashboard";
import { asOwner, hasDatabase } from "./db";
import { callTool } from "./mcp";
import { type Connection, connect } from "./oauth";

// show_sales_dashboard (step 19) against a small company whose every number is
// known. One Widget (10 each) order on the 10th of each month from January to
// June 2026, month m selling m × 10 Widgets (so 100, 200, ... 600), plus one
// large May order of 100 Widgets (1,000). Settings: large sales from 600, a
// monthly target of 1,000. Erin's company has none of it and must see none.

const MONTHLY = [1, 2, 3, 4, 5, 6].map((m) => ({ number: `DB-${m}`, date: `2026-0${m}-10`, quantity: m * 10 }));
const ORDERS = [...MONTHLY, { number: "DB-BIG", date: "2026-05-20", quantity: 100 }];

let dina: Connection;
let erin: Connection;

beforeAll(async () => {
  [dina, erin] = await Promise.all([connect(), connect()]);
  if (hasDatabase) await seed(dina.orgId);
});

afterAll(async () => {
  if (hasDatabase) {
    await asOwner(
      ["order_items", "orders", "products", "customers", "categories", "company_settings"].map((table) => ({
        text: `delete from ${table} where org_id = any($1::text[])`,
        params: [[dina.orgId, erin.orgId]],
      })),
    );
  }
});

async function dashboard(who: Connection, args: Record<string, unknown>): Promise<DashboardOutput> {
  const result = await callTool(who.accessToken, "show_sales_dashboard", args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent as unknown as DashboardOutput;
}

function panel<K extends DashboardPanel["kind"]>(out: DashboardOutput, kind: K): Extract<DashboardPanel, { kind: K }> {
  const found = out.panels.find((p) => p.kind === kind);
  expect(found, kind).toBeDefined();
  return found as Extract<DashboardPanel, { kind: K }>;
}

describe.skipIf(!hasDatabase)("show_sales_dashboard", () => {
  it("compares a whole month with the whole month before", async () => {
    const out = await dashboard(dina, { panels: ["kpis"], start_date: "2026-05-01", end_date: "2026-05-31" });
    expect(out.comparison).toEqual({ kind: "previous_period", startDate: "2026-04-01", endDate: "2026-04-30" });
    expect(out.currency).toBe("PKR");
    const byKey = Object.fromEntries(panel(out, "kpis").items.map((i) => [i.key, i]));
    expect(byKey.revenue).toMatchObject({ value: 1500, previous: 400, change: 2.75 });
    expect(byKey.orders).toMatchObject({ value: 2, previous: 1, change: 1 });
  });

  it("returns the panels in the order asked for, read from one company", async () => {
    const out = await dashboard(dina, {
      panels: ["top_customers", "trend", "large_orders"],
      start_date: "2026-05-01",
      end_date: "2026-05-31",
      compare_to: "none",
    });
    expect(out.panels.map((p) => p.kind)).toEqual(["top_customers", "trend", "large_orders"]);
    expect(out.comparison).toBeNull();
    // A one-month period still shows six months of trend, so there's a shape to
    // read, and December (no sales) shows as 0 instead of being skipped.
    const trend = panel(out, "trend").points;
    expect(trend.map((p) => p.month)).toEqual(["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05"]);
    expect(trend.map((p) => p.revenue)).toEqual([0, 100, 200, 300, 400, 1500]);
  });

  it("finds large orders with the company's own threshold, in one query", async () => {
    const out = await dashboard(dina, { panels: ["large_orders"], start_date: "2026-05-01", end_date: "2026-05-31", compare_to: "none" });
    const large = panel(out, "large_orders");
    expect(large.threshold).toBe(600);
    expect(large.orders.map((o) => o.order_number)).toEqual(["DB-BIG"]);
    expect(large.matching).toBe(1);

    // The same filter on list_orders, all time: June's 600 counts (at or above the threshold).
    const listed = await callTool(dina.accessToken, "list_orders", { min_total: 600 });
    expect(((listed.structuredContent as { orders: { order_number: string }[] }).orders.map((o) => o.order_number)).sort()).toEqual(["DB-6", "DB-BIG"]);
  });

  it("forecasts from complete months only, and refuses with too few", async () => {
    const enough = panel(await dashboard(dina, { panels: ["forecast"], end_date: "2026-06-30", compare_to: "none" }), "forecast");
    expect(enough.unavailable).toBeNull();
    expect(enough.history.map((h) => h.month)).toEqual(["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"]);
    expect(enough.projection.map((p) => p.month)).toEqual(["2026-07", "2026-08", "2026-09"]);
    for (const p of enough.projection) expect(p.revenue).toBeGreaterThanOrEqual(0);

    // As of 15 April, April isn't complete: three months is too few.
    const tooFew = panel(await dashboard(dina, { panels: ["forecast"], end_date: "2026-04-15", compare_to: "none" }), "forecast");
    expect(tooFew.unavailable).toMatch(/at least 4 complete months/);
    expect(tooFew.projection).toEqual([]);
  });

  it("measures a past month against the monthly target", async () => {
    const out = await dashboard(dina, { panels: ["target_progress"], start_date: "2026-05-01", end_date: "2026-05-31", compare_to: "none" });
    expect(panel(out, "target_progress")).toMatchObject({
      month: "2026-05",
      target: 1000,
      revenue: 1500,
      orders: 2,
      days_elapsed: 31,
      days_in_month: 31,
      projected_month_end: null, // the month is over: nothing to project
      unavailable: null,
    });
  });

  it("asks for both dates before comparing", async () => {
    const result = await callTool(dina.accessToken, "show_sales_dashboard", { panels: ["kpis"], start_date: "2026-05-01" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/needs both start_date and end_date/);
  });

  it("shows another company nothing of Dina's, and says what isn't set up", async () => {
    const out = await dashboard(erin, { panels: ["kpis", "top_customers", "large_orders", "target_progress"], compare_to: "none" });
    expect(JSON.stringify(out)).not.toContain("Dashboard Buyer");
    expect(panel(out, "kpis").items.find((i) => i.key === "revenue")?.value).toBe(0);
    expect(panel(out, "large_orders").unavailable).toMatch(/threshold isn't set/);
    expect(panel(out, "target_progress").unavailable).toMatch(/no monthly sales target/);
  });
});

async function seed(org: string): Promise<void> {
  await asOwner([
    {
      text: `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by)
             values ($1, 'PKR', 1, 600, 1000, 'test-seed')`,
      params: [org],
    },
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [org] },
    { text: "insert into customers (org_id, name, email, city) values ($1, 'Dashboard Buyer', 'buyer@dashboard.test', 'Lahore')", params: [org] },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, category_id, 'Widget', 10 from categories where org_id = $1`,
      params: [org],
    },
    {
      text: `insert into orders (org_id, order_number, customer_id, order_date)
             select $1, o.number, cu.customer_id, o.date::date
               from json_to_recordset($2::json) as o (number text, date text)
               join customers cu on cu.org_id = $1`,
      params: [org, JSON.stringify(ORDERS)],
    },
    {
      text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select $1, o.order_id, p.product_id, l.quantity, p.catalog_price
               from json_to_recordset($2::json) as l (number text, quantity int)
               join orders o   on o.org_id = $1 and o.order_number = l.number
               join products p on p.org_id = $1 and p.name = 'Widget'`,
      params: [org, JSON.stringify(ORDERS)],
    },
  ]);
}
