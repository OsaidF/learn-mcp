import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { env } from "cloudflare:workers";
import { compareDesigns, COMPARISONS, type ComparisonName } from "../src/db/comparisons";
import { createOrder, OrderRejected } from "../src/db/create-order";
import { listOrders } from "../src/db/orders";
import { answerQuestion, QUESTION_NAMES } from "../src/db/questions";
import { describeSchema } from "../src/db/schema-catalog";
import { salesSummary } from "../src/db/summary";
import type { Tx } from "../src/db/tenant";
import { asConnector, asOwner, attempt, hasDatabase } from "./db";
import { callTool, type ToolResult } from "./mcp";
import { type Connection, connect } from "./oauth";

// The data matrix (book lesson 19.12). Two companies, each with exactly one
// row in every company table. Acting as Bobcat, every layer is tried against
// Aardvark's rows, and must find none of them, while still finding its own:
//
//   1. tables   the connector role straight on every table: read, update,
//               delete and insert across the line. Proves the policies.
//   2. queries  every fixed query in src/db/, run as the OWNER (which bypasses
//               row-level security) for Bobcat's company. Proves each query's
//               own WHERE org_id = $1, the first guard, without relying on RLS.
//   3. tools    every MCP tool, called as Bobcat's signed-in user through
//               /mcp, Hyperdrive and forTenant. Proves the whole path.
//
// Every layer also checks that Bobcat still sees its OWN row. A guard that
// hides everything would pass a "sees nothing of Aardvark" test; this catches
// it (a query that runs outside forTenant sees nothing at all).

type Company = { name: string; email: string; city: string; product: string; category: string; order: string };
const AARDVARK: Company = {
  name: "Aardvark Traders",
  email: "buy@aardvark.test",
  city: "Aardvark City",
  product: "Aardvark Anvil",
  category: "Aardvark Gear",
  order: "SO-7001",
};
const BOBCAT: Company = {
  name: "Bobcat Supplies",
  email: "buy@bobcat.test",
  city: "Bobcat City",
  product: "Bobcat Bolt",
  category: "Bobcat Gear",
  order: "SO-8001",
};

let aardvark: Connection;
let bobcat: Connection;

/** Anything in this text that belongs to Aardvark: its words, its order number or its company ID. */
function aardvarkTraces(value: unknown): string[] {
  const text = JSON.stringify(value);
  return [/aardvark/i, new RegExp(AARDVARK.order), new RegExp(aardvark.orgId)].filter((re) => re.test(text)).map(String);
}

const BUSINESS_TABLES = ["public.categories", "public.customers", "public.products", "public.orders", "public.order_items"];
const STAGING_TABLES = ["staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf"];

beforeAll(async () => {
  [aardvark, bobcat] = await Promise.all([connect(), connect()]);
  if (hasDatabase) {
    await seed(aardvark.orgId, AARDVARK);
    await seed(bobcat.orgId, BOBCAT);
  }
});

afterAll(async () => {
  if (!hasDatabase) return;
  const tables = ["public.order_items", "public.orders", "public.products", "public.customers", "public.categories"]
    .concat(["staging.order_lines_2nf", "staging.orders_2nf", "staging.products_2nf", "staging.sales_1nf", "staging.flat_sales"]);
  await asOwner(tables.map((table) => ({ text: `delete from ${table} where org_id = any($1::text[])`, params: [[aardvark.orgId, bobcat.orgId]] })));
});

describe.skipIf(!hasDatabase)("data matrix, layer 1: every table, as the connector role", () => {
  for (const table of [...BUSINESS_TABLES, ...STAGING_TABLES]) {
    it(`${table}: Bobcat reads only its own row and can't reach Aardvark's`, async () => {
      await asConnector(bobcat.orgId, async (client) => {
        const all = await client.query(`select org_id from ${table}`);
        expect(all.rows).toEqual([{ org_id: bobcat.orgId }]);
        const theirs = await client.query(`select count(*)::int as n from ${table} where org_id = $1`, [aardvark.orgId]);
        expect(theirs.rows[0].n).toBe(0);
      });
    });
  }

  for (const table of BUSINESS_TABLES) {
    it(`${table}: Bobcat can't update, delete or insert Aardvark's rows`, async () => {
      await asConnector(bobcat.orgId, async (client) => {
        const updated = await client.query(`update ${table} set org_id = org_id where org_id = $1`, [aardvark.orgId]);
        expect(updated.rowCount).toBe(0);
        const deleted = await client.query(`delete from ${table} where org_id = $1`, [aardvark.orgId]);
        expect(deleted.rowCount).toBe(0);
        // Moving its own row into Aardvark's company is a write the policy must refuse.
        const moved = await attempt(client, () => client.query(`update ${table} set org_id = $1 where org_id = $2`, [aardvark.orgId, bobcat.orgId]));
        expect(moved).toBe("42501");
      });
    });
  }

  it("public.categories: Bobcat can't insert a row for Aardvark, but can for itself", async () => {
    await asConnector(bobcat.orgId, async (client) => {
      const forThem = await attempt(client, () => client.query("insert into categories (org_id, name) values ($1, 'Planted')", [aardvark.orgId]));
      expect(forThem).toBe("42501");
      const forUs = await attempt(client, () => client.query("insert into categories (org_id, name) values ($1, 'Planted')", [bobcat.orgId]));
      expect(forUs).toBe("none");
    });
  });

  it("public.orders: Bobcat can't insert an order for Aardvark", async () => {
    await asConnector(bobcat.orgId, async (client) => {
      const code = await attempt(client, () =>
        client.query(
          `insert into orders (org_id, order_number, customer_id, order_date)
           select $1, 'SO-SNEAKY', customer_id, current_date from customers where org_id = $2`,
          [aardvark.orgId, bobcat.orgId],
        ),
      );
      // 42501: refused by the policy. (A foreign key error would also mean
      // nothing was written, but only the policy proves WITH CHECK is there.)
      expect(code).toBe("42501");
    });
  });
});

describe.skipIf(!hasDatabase)("data matrix, layer 2: every fixed query, without row-level security", () => {
  /** A Tx for Bobcat's company on an owner connection: the owner bypasses RLS, so only each query's own WHERE protects Aardvark. */
  async function withOwnerTx<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
    const client = new Client({ connectionString: (env as unknown as { TEST_OWNER_DATABASE_URL: string }).TEST_OWNER_DATABASE_URL });
    client.on("error", () => undefined);
    await client.connect();
    try {
      await client.query("begin");
      return await run({
        queryForCompany: async (text, params = []) => (await client.query(text, [bobcat.orgId, ...params])).rows,
        query: async (text, params = []) => (await client.query(text, params)).rows,
      });
    } finally {
      await client.query("rollback").catch(() => undefined); // createOrder below must leave nothing
      await client.end();
    }
  }

  it("answer_business_question: all ten questions", async () => {
    const answers = await withOwnerTx((tx) =>
      Promise.all(QUESTION_NAMES.map(async (q) => ({ q, rows: await answerQuestion(tx, q, { limit: 25 }) }))),
    );
    for (const { q, rows } of answers) expect(aardvarkTraces(rows), q).toEqual([]);
    expect(JSON.stringify(answers.find((a) => a.q === "best_customers")?.rows)).toContain(BOBCAT.name);
  });

  it("compare_designs: every comparison", async () => {
    const names = Object.keys(COMPARISONS) as ComparisonName[];
    const results = await withOwnerTx((tx) => Promise.all(names.map((n) => compareDesigns(tx, n))));
    for (const [i, result] of results.entries()) expect(aardvarkTraces(result), names[i]).toEqual([]);
    expect(results[0]?.hasData).toBe(true);
  });

  it("describe_schema: row counts", async () => {
    const tables = await withOwnerTx((tx) => describeSchema(tx, "all"));
    for (const table of tables) expect({ table: table.table, rows: table.rowsInYourCompany }).toEqual({ table: table.table, rows: 1 });
  });

  it("list_orders: the list, and a filter naming Aardvark's customer", async () => {
    const [all, filtered] = await withOwnerTx(async (tx) => [
      await listOrders(tx, {}, 50, undefined),
      await listOrders(tx, { customer: AARDVARK.name }, 50, undefined),
    ]);
    expect(all.orders.map((o) => o.order_number)).toEqual([BOBCAT.order]);
    expect(aardvarkTraces(all)).toEqual([]);
    expect(filtered).toMatchObject({ orders: [], matching: 0 });
  });

  it("get_sales_summary: by month, product and customer", async () => {
    const summaries = await withOwnerTx((tx) =>
      Promise.all((["month", "product", "customer"] as const).map((g) => salesSummary(tx, g, { limit: 25 }))),
    );
    for (const summary of summaries) {
      expect(aardvarkTraces(summary)).toEqual([]);
      expect(summary.totals.orders).toBe(1);
    }
  });

  it("create_order: Aardvark's customer and product are not found", async () => {
    const attemptOrder = (customer: string, product: string) =>
      withOwnerTx((tx) => createOrder(tx, { customer, items: [{ product, quantity: 1 }] })).then(
        () => "created",
        (error) => (error instanceof OrderRejected ? error.message : `unexpected: ${String(error)}`),
      );
    expect(await attemptOrder(AARDVARK.name, BOBCAT.product)).toContain("No customer named");
    expect(await attemptOrder(BOBCAT.name, AARDVARK.product)).toContain("No product named");
  });
});

describe.skipIf(!hasDatabase)("data matrix, layer 3: every tool, as Bobcat's signed-in user", () => {
  const call = (name: string, args: Record<string, unknown> = {}) => callTool(bobcat.accessToken, name, args);
  const clean = (label: string, result: ToolResult) => expect(aardvarkTraces(result), label).toEqual([]);

  it("whoami and list_company_members", async () => {
    for (const [name, result] of [
      ["whoami", await call("whoami")],
      ["list_company_members", await call("list_company_members")],
    ] as const) {
      expect(result.isError, name).toBeFalsy();
      clean(name, result);
    }
  });

  it("describe_schema", async () => {
    const result = await call("describe_schema", { design: "all" });
    clean("describe_schema", result);
    const tables = result.structuredContent?.tables as { table: string; rowsInYourCompany: number }[];
    expect(tables.every((t) => t.rowsInYourCompany === 1)).toBe(true);
  });

  it("answer_business_question: all ten questions", async () => {
    const results = await Promise.all(QUESTION_NAMES.map((question) => call("answer_business_question", { question, limit: 25 })));
    for (const [i, result] of results.entries()) {
      expect(result.isError, QUESTION_NAMES[i]).toBeFalsy();
      clean(QUESTION_NAMES[i]!, result);
    }
    expect(JSON.stringify(results[QUESTION_NAMES.indexOf("best_customers")])).toContain(BOBCAT.name);
  });

  it("compare_designs: every comparison", async () => {
    const names = Object.keys(COMPARISONS);
    const results = await Promise.all(names.map((question) => call("compare_designs", { question })));
    for (const [i, result] of results.entries()) {
      expect(result.isError, names[i]).toBeFalsy();
      clean(names[i]!, result);
    }
  });

  it("list_orders: its own order only; Aardvark's customer looks exactly like a customer that doesn't exist", async () => {
    const all = await call("list_orders");
    clean("list_orders", all);
    expect((all.structuredContent?.orders as { order_number: string }[]).map((o) => o.order_number)).toEqual([BOBCAT.order]);

    const theirs = await call("list_orders", { customer: AARDVARK.name });
    const nobody = await call("list_orders", { customer: "Zebra Nobody Ltd" });
    expect(theirs.structuredContent).toEqual({ orders: [], matching: 0, next_cursor: null });
    expect(theirs.content[0]?.text.replace(AARDVARK.name, "X")).toBe(nobody.content[0]?.text.replace("Zebra Nobody Ltd", "X"));
  });

  it("get_sales_summary: by month, product and customer", async () => {
    const results = await Promise.all(["month", "product", "customer"].map((group_by) => call("get_sales_summary", { group_by })));
    for (const result of results) {
      expect(result.isError).toBeFalsy();
      clean("get_sales_summary", result);
      expect(result.structuredContent?.totals).toMatchObject({ orders: 1 });
    }
    expect(JSON.stringify(results[1])).toContain(BOBCAT.product);
  });

  it("create_order: Aardvark's customer and product get the same words as ones that don't exist", async () => {
    const [theirCustomer, noCustomer, theirProduct, noProduct] = await Promise.all([
      call("create_order", { customer: AARDVARK.name, items: [{ product: BOBCAT.product, quantity: 1 }] }),
      call("create_order", { customer: "Zebra Nobody Ltd", items: [{ product: BOBCAT.product, quantity: 1 }] }),
      call("create_order", { customer: BOBCAT.name, items: [{ product: AARDVARK.product, quantity: 1 }] }),
      call("create_order", { customer: BOBCAT.name, items: [{ product: "Zebra Nothing", quantity: 1 }] }),
    ]);
    for (const result of [theirCustomer, noCustomer, theirProduct, noProduct]) expect(result.isError).toBe(true);
    expect(theirCustomer.content[0]?.text.replace(AARDVARK.name, "X")).toBe(noCustomer.content[0]?.text.replace("Zebra Nobody Ltd", "X"));
    expect(theirProduct.content[0]?.text.replace(AARDVARK.product, "X")).toBe(noProduct.content[0]?.text.replace("Zebra Nothing", "X"));
  });
});

/** One row in every company table, as the owner. */
async function seed(org: string, c: Company): Promise<void> {
  const day = "2026-05-05";
  await asOwner([
    {
      text: `insert into staging.flat_sales (org_id, row_number, order_number, order_date, customer_name, customer_email,
               customer_city, product_name, product_category, unit_price, quantity)
             values ($1, 1, $2, $3, $4, $5, $6, $7, $8, '9.50', '2')`,
      params: [org, c.order, day, c.name, c.email, c.city, c.product, c.category],
    },
    {
      text: `insert into staging.sales_1nf (org_id, order_number, order_date, customer_name, customer_email, customer_city,
               product_name, product_category, unit_price, quantity)
             values ($1, $2, $3, $4, $5, $6, $7, $8, 9.50, 2)`,
      params: [org, c.order, day, c.name, c.email, c.city, c.product, c.category],
    },
    {
      text: `insert into staging.orders_2nf (org_id, order_number, order_date, customer_name, customer_email, customer_city)
             values ($1, $2, $3, $4, $5, $6)`,
      params: [org, c.order, day, c.name, c.email, c.city],
    },
    { text: "insert into staging.products_2nf (org_id, product_name, product_category) values ($1, $2, $3)", params: [org, c.product, c.category] },
    {
      text: "insert into staging.order_lines_2nf (org_id, order_number, product_name, unit_price, quantity) values ($1, $2, $3, 9.50, 2)",
      params: [org, c.order, c.product],
    },
    { text: "insert into categories (org_id, name) values ($1, $2)", params: [org, c.category] },
    { text: "insert into customers (org_id, name, email, city) values ($1, $2, $3, $4)", params: [org, c.name, c.email, c.city] },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, category_id, $2, 9.50 from categories where org_id = $1`,
      params: [org, c.product],
    },
    {
      text: `insert into orders (org_id, order_number, customer_id, order_date)
             select $1, $2, customer_id, $3::date from customers where org_id = $1`,
      params: [org, c.order, day],
    },
    {
      text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select $1, o.order_id, p.product_id, 2, 9.50 from orders o, products p where o.org_id = $1 and p.org_id = $1`,
      params: [org],
    },
  ]);
}
