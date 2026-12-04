import { env } from "cloudflare:workers";
import { neon } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool } from "./mcp";
import { type Connection, connect } from "./oauth";

// Each company sees only its own sales, and only admins may list members.
// Two real users, each signed up through the OAuth flow, each in their own
// personal company. Alice's company gets a tiny sales history of its own;
// Bob's gets none. Neither may ever see the other's rows, or the demo
// company's rows that are also in the database.

const hasDatabase = Boolean(env.DATABASE_URL);

let alice: Connection;
let bob: Connection;

beforeAll(async () => {
  [alice, bob] = await Promise.all([connect(), connect()]);
  if (hasDatabase) await seedAlice(alice.orgId);
});

afterAll(async () => {
  if (hasDatabase) await removeCompanies([alice.orgId, bob.orgId]);
});

describe.skipIf(!hasDatabase)("sales data stays inside its company", () => {
  it("answer_business_question: Alice sees her own customer and revenue", async () => {
    const result = await callTool(alice.accessToken, "answer_business_question", { question: "best_customers" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.rows).toEqual([
      { customer: "Alice Customer Co", city: "Karachi", orders: 2, revenue: 90 },
    ]);
  });

  it("answer_business_question: Bob sees nothing of Alice's or the demo company's", async () => {
    const result = await callTool(bob.accessToken, "answer_business_question", { question: "best_customers" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.rows).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("Alice Customer Co");
    expect(JSON.stringify(result)).not.toContain("Harbor Lane");
  });

  it("an org_id argument can't pick another company", async () => {
    // The tool has no such argument; whatever happens to it, Bob still only
    // gets Bob's company.
    const { rows } = await callToolRows(bob, "answer_business_question", { question: "top_products", org_id: alice.orgId });
    expect(rows).toEqual([]);
  });

  it("every question runs and stays in Alice's company", async () => {
    for (const question of [
      "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
      "average_order_value", "slow_movers", "inactive_customers", "price_changes", "repeat_customers",
    ]) {
      const result = await callTool(alice.accessToken, "answer_business_question", { question });
      expect(result.isError, `${question}: ${result.content[0]?.text}`).toBeFalsy();
      expect(JSON.stringify(result), question).not.toContain("Harbor Lane");
    }
    const monthly = await callToolRows(alice, "answer_business_question", { question: "monthly_revenue" });
    expect(monthly.rows).toEqual([
      { month: "2026-01", orders: 1, revenue: 30 },
      { month: "2026-02", orders: 1, revenue: 60 },
    ]);
    const february = await callToolRows(alice, "answer_business_question", {
      question: "monthly_revenue", start_date: "2026-02-01", end_date: "2026-02-28",
    });
    expect(february.rows).toEqual([{ month: "2026-02", orders: 1, revenue: 60 }]);
  });

  it("describe_schema counts only the caller's rows", async () => {
    const alices = await callTool(alice.accessToken, "describe_schema", {});
    const bobs = await callTool(bob.accessToken, "describe_schema", {});
    const counts = (r: typeof alices) =>
      Object.fromEntries((r.structuredContent?.tables as { table: string; rowsInYourCompany: number }[]).map((t) => [t.table, t.rowsInYourCompany]));
    expect(counts(alices)).toEqual({
      "public.categories": 1, "public.customers": 1, "public.products": 2, "public.orders": 2, "public.order_items": 3,
    });
    expect(Object.values(counts(bobs))).toEqual([0, 0, 0, 0, 0]);
  });

  it("describe_schema shows the company in every key", async () => {
    const result = await callTool(alice.accessToken, "describe_schema", { design: "normalized" });
    const tables = result.structuredContent?.tables as { constraints: { kind: string; definition: string }[] }[];
    for (const table of tables) {
      for (const key of table.constraints.filter((k) => k.kind !== "check")) {
        expect(key.definition).toMatch(/^(PRIMARY KEY|UNIQUE|FOREIGN KEY) \(org_id, /);
      }
    }
  });

  it("compare_designs: Alice's spreadsheet anomalies, and nothing for Bob", async () => {
    const result = await callTool(alice.accessToken, "compare_designs", { question: "total_revenue" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.differences).toEqual(
      expect.arrayContaining([
        { label: "revenue", flat: 30, normalized: 90 },
        { label: "rows that can't be totaled", flat: 1, normalized: 0 },
      ]),
    );
    const kinds = (result.structuredContent?.anomalies as { kind: string }[]).map((a) => a.kind);
    expect(kinds).toContain("several values in one cell (breaks 1NF)");
    expect(kinds).toContain("one customer, several cities (update anomaly)");

    const cities = await callTool(alice.accessToken, "compare_designs", { question: "revenue_by_city" });
    expect(cities.structuredContent?.differences).toEqual(
      expect.arrayContaining([{ label: "Lahore", flat: 30, normalized: null }]),
    );

    const bobs = await callTool(bob.accessToken, "compare_designs", { question: "total_revenue" });
    expect(bobs.content[0]?.text).toContain("no sales data");
    expect(JSON.stringify(bobs)).not.toContain("Alice Customer Co");
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company's members for an admin", async () => {
    const result = await callTool(alice.accessToken, "list_company_members");
    expect(result.isError).toBeFalsy();
    const members = result.structuredContent?.members as { email: string; role: string }[];
    expect(members).toEqual([expect.objectContaining({ email: alice.email, role: "admin" })]);
    // Only Alice's company: Bob is in his own.
    expect(JSON.stringify(result)).not.toContain(bob.email);
  });

  it("returns a clear 403-style error to a member", async () => {
    const member = await connect();
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(member.userId, member.orgId)
      .run();
    const result = await callTool(member.accessToken, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect(result.content[0]?.text).toContain("only company admins");
    expect(result.structuredContent).toBeUndefined();
  });
});

async function callToolRows(who: Connection, name: string, args: Record<string, unknown>) {
  const result = await callTool(who.accessToken, name, args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return { rows: result.structuredContent?.rows as Record<string, unknown>[] };
}

/**
 * Alice's company: one customer who moved from Lahore to Karachi, two orders,
 * the second typed into the spreadsheet as one row with two products in each
 * cell. Revenue: 3 × 10 = 30 in January, 1 × 10 + 2 × 25 = 60 in February.
 */
async function seedAlice(org: string): Promise<void> {
  const sql = neon(env.DATABASE_URL);
  await sql.transaction([
    sql.query(
      `insert into staging.flat_sales
         (org_id, row_number, order_number, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       values ($1, 1, 'SO-1', '2026-01-10', 'Alice Customer Co', 'buyer@alicecustomer.test', 'Lahore', 'Widget', 'Parts', '10.00', '3'),
              ($1, 2, 'SO-2', '2026-02-10', 'Alice Customer Co', 'buyer@alicecustomer.test', 'Karachi', 'Widget; Gadget', 'Parts; Parts', '10.00; 25.00', '1; 2')`,
      [org],
    ),
    sql.query(`insert into categories (org_id, name) values ($1, 'Parts')`, [org]),
    sql.query(`insert into customers (org_id, name, email, city) values ($1, 'Alice Customer Co', 'buyer@alicecustomer.test', 'Karachi')`, [org]),
    sql.query(
      `insert into products (org_id, category_id, name, catalog_price)
       select $1, category_id, p.name, p.price from categories, (values ('Widget', 10.00), ('Gadget', 25.00)) as p (name, price)
        where org_id = $1`,
      [org],
    ),
    sql.query(
      `insert into orders (org_id, order_number, customer_id, order_date)
       select $1, o.num, customer_id, o.day::date from customers, (values ('SO-1', '2026-01-10'), ('SO-2', '2026-02-10')) as o (num, day)
        where org_id = $1`,
      [org],
    ),
    sql.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, o.order_id, p.product_id, l.qty, l.price
         from (values ('SO-1', 'Widget', 3, 10.00), ('SO-2', 'Widget', 1, 10.00), ('SO-2', 'Gadget', 2, 25.00)) as l (num, product, qty, price)
         join orders o   on o.org_id = $1 and o.order_number = l.num
         join products p on p.org_id = $1 and p.name = l.product`,
      [org],
    ),
  ]);
}

async function removeCompanies(orgs: string[]): Promise<void> {
  const sql = neon(env.DATABASE_URL);
  // Children first, so no foreign key is left pointing at a deleted row.
  await sql.transaction(
    ["order_items", "orders", "products", "customers", "categories", "staging.flat_sales"].map((table) =>
      sql.query(`delete from ${table} where org_id = any($1::text[])`, [orgs]),
    ),
  );
}
