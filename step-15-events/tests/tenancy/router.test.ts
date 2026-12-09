import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseFor, TenantRoutingError } from "../../src/tenant/router";
import { asOwner, hasTenantDatabases, ownerRows, type TenantDatabase } from "../../test/db";
import { callTool, callWithStatus as call } from "../../test/mcp";
import { type Connection, connect } from "../../test/oauth";

// The tenant router and the tenants catalog: a shared company's tools reach
// the shared tables, an enterprise company's reach its own Neon database, and
// a bad or missing catalog row is refused instead of guessed.

const setTier = (orgId: string, tier: "shared" | "enterprise", binding: string | null) =>
  env.AUTH_DB.prepare("update tenants set tier = ?, db_binding = ? where org_id = ?").bind(tier, binding, orgId).run();

describe("databaseFor", () => {
  it("sends a shared company to the shared database", () => {
    expect(databaseFor({ tier: "shared", dbBinding: null })).toBe(env.HYPERDRIVE);
  });

  it("sends an enterprise company to its own database", () => {
    expect(databaseFor({ tier: "enterprise", dbBinding: "TENANT_DB_RETAILER" })).toBe(env.TENANT_DB_RETAILER);
  });

  it("never falls back to the shared database for an enterprise company", () => {
    for (const dbBinding of [null, "TENANT_DB_GHOST", "HYPERDRIVE", "AUTH_DB"]) {
      expect(() => databaseFor({ tier: "enterprise", dbBinding }), String(dbBinding)).toThrow(TenantRoutingError);
    }
  });

  it("refuses a shared company that names a database", () => {
    expect(() => databaseFor({ tier: "shared", dbBinding: "TENANT_DB_RETAILER" })).toThrow(TenantRoutingError);
  });
});

describe("the tenants catalog", () => {
  it("gets a shared row for every new company", async () => {
    const newcomer = await connect();
    const row = await env.AUTH_DB.prepare("select tier, db_binding from tenants where org_id = ?").bind(newcomer.orgId).first();
    expect(row).toEqual({ tier: "shared", db_binding: null });
  });

  it("refuses a company with no catalog row, rather than assuming shared", async () => {
    const lost = await connect();
    await env.AUTH_DB.prepare("delete from tenants where org_id = ?").bind(lost.orgId).run();
    const { status, text } = await call(lost.accessToken, "whoami");
    expect(status).toBe(403);
    expect(text).toContain("isn't set up on this server");
  });

  it("can't hold a half-routed row", async () => {
    const owner = await connect();
    for (const [tier, binding] of [
      ["shared", "TENANT_DB_RETAILER"],
      ["enterprise", null],
      ["enterprise", "AUTH_DB"],
      ["dedicated", "TENANT_DB_RETAILER"],
    ] as const) {
      await expect(
        env.AUTH_DB.prepare("update tenants set tier = ?, db_binding = ? where org_id = ?").bind(tier, binding, owner.orgId).run(),
        `${tier} ${binding}`,
      ).rejects.toThrow(/CHECK constraint/);
    }
  });

  it("an enterprise company with a binding the router doesn't know gets a clear error, not the shared data", async () => {
    const ghost = await connect();
    await setTier(ghost.orgId, "enterprise", "TENANT_DB_GHOST");
    const me = await call(ghost.accessToken, "whoami");
    expect(me.result?.structuredContent).toMatchObject({ tier: "enterprise" });
    expect(me.result?.structuredContent).not.toHaveProperty("dbBinding");

    const result = await callTool(ghost.accessToken, "get_sales_summary", { group_by: "month" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("isn't configured for it");
  });
});

describe.skipIf(!hasTenantDatabases)("an enterprise company's data lives only in its own database", () => {
  // Rita's company is enterprise (the retailer's database); Sam's is shared.
  // Both have a customer with the same name, in different cities, so every
  // answer shows which database it came from.
  let rita: Connection;
  let sam: Connection;

  beforeAll(async () => {
    [rita, sam] = await Promise.all([connect(), connect()]);
    await setTier(rita.orgId, "enterprise", "TENANT_DB_RETAILER");
    await seed(rita.orgId, "retailer", "Lahore");
    await seed(sam.orgId, "shared", "Karachi");
    // A decoy: rows under Rita's company ID in the SHARED database. Row-level
    // security would happily show them to Rita's company; only the router
    // keeps her tools away from that database altogether.
    await seed(rita.orgId, "shared", "Decoy City");
  });

  afterAll(async () => {
    await removeCompanies([rita.orgId, sam.orgId], "retailer");
    await removeCompanies([rita.orgId, sam.orgId], "shared");
  });

  it("reads an enterprise company's data from its own database, never the shared one", async () => {
    const result = await callTool(rita.accessToken, "answer_business_question", { question: "best_customers" });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent?.rows).toEqual([{ customer: "Same Name Traders", city: "Lahore", orders: 1, revenue: 20 }]);
    expect(JSON.stringify(result)).not.toContain("Decoy City");
  });

  it("reads a shared company's data from the shared database", async () => {
    const result = await callTool(sam.accessToken, "answer_business_question", { question: "best_customers" });
    expect(result.structuredContent?.rows).toEqual([{ customer: "Same Name Traders", city: "Karachi", orders: 1, revenue: 20 }]);
  });

  it("writes an enterprise company's new order to its own database only", async () => {
    const count = async (database: TenantDatabase) =>
      Number((await ownerRows("select count(*)::int as n from orders where org_id = $1", [rita.orgId], database))[0]?.n);
    const [retailerBefore, sharedBefore] = [await count("retailer"), await count("shared")];

    const result = await callTool(rita.accessToken, "create_order", {
      customer: "Same Name Traders",
      items: [{ product: "Widget", quantity: 1 }],
      order_date: "2026-06-01",
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();

    expect(await count("retailer")).toBe(retailerBefore + 1);
    expect(await count("shared")).toBe(sharedBefore);
  });

  it("follows the catalog: moving the company back to shared moves its tools with it", async () => {
    await setTier(rita.orgId, "shared", null);
    try {
      const result = await callTool(rita.accessToken, "answer_business_question", { question: "best_customers" });
      // Now the router picks the shared database, where only the decoy is.
      expect(result.structuredContent?.rows).toEqual([expect.objectContaining({ city: "Decoy City" })]);
    } finally {
      await setTier(rita.orgId, "enterprise", "TENANT_DB_RETAILER");
    }
  });
});

/** One customer in `city`, one product, one order of 2 × 10.00, in the named database. */
async function seed(org: string, database: TenantDatabase, city: string): Promise<void> {
  await asOwner(
    [
      { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [org] },
      {
        text: "insert into customers (org_id, name, email, city) values ($1, 'Same Name Traders', 'buyer@samename.test', $2)",
        params: [org, city],
      },
      {
        text: `insert into products (org_id, category_id, name, catalog_price)
               select $1, category_id, 'Widget', 10.00 from categories where org_id = $1`,
        params: [org],
      },
      {
        text: `insert into orders (org_id, order_number, customer_id, order_date)
               select $1, 'SO-1', customer_id, '2026-01-10' from customers where org_id = $1`,
        params: [org],
      },
      {
        text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
               select $1, o.order_id, p.product_id, 2, 10.00
                 from orders o join products p on p.org_id = o.org_id where o.org_id = $1`,
        params: [org],
      },
    ],
    database,
  );
}

async function removeCompanies(orgs: string[], database: TenantDatabase): Promise<void> {
  await asOwner(
    ["order_items", "orders", "products", "customers", "categories"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
    database,
  );
}
