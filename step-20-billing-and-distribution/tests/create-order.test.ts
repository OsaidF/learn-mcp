import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrder } from "../src/db/create-order";
import { forTenant } from "../src/db/tenant";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool } from "./mcp";
import { type Connection, connect } from "./oauth";

// create_order: validated input, one transaction, prices copied from the
// catalog. Erin's company has two customers and three products and no orders
// yet; Frank's company has nothing and must not be able to order from Erin's.

let erin: Connection;
let frank: Connection;

beforeAll(async () => {
  [erin, frank] = await Promise.all([connect(), connect()]);
  if (hasDatabase) {
    await asOwner([
      { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [erin.orgId] },
      {
        text: `insert into customers (org_id, name, email, city) values
                 ($1, 'Harbor Lane Café', 'buyer@harborlane.test', 'Seattle'),
                 ($1, 'Northwind Deli', 'orders@northwind.test', 'Tacoma')`,
        params: [erin.orgId],
      },
      {
        text: `insert into products (org_id, category_id, name, catalog_price)
               select $1, category_id, p.name, p.price from categories, (values ('Widget', 10.00), ('Gadget', 25.50), ('Sprocket', 4.25)) as p (name, price)
                where org_id = $1`,
        params: [erin.orgId],
      },
    ]);
  }
});

afterAll(async () => {
  if (hasDatabase) {
    await asOwner(
      ["order_items", "orders", "products", "customers", "categories"].map((table) => ({
        text: `delete from ${table} where org_id = any($1::text[])`,
        params: [[erin.orgId, frank.orgId]],
      })),
    );
  }
});

const orderCount = async (org: string) =>
  Number((await ownerRows("select count(*)::int as n from orders where org_id = $1", [org]))[0]?.n);

describe.skipIf(!hasDatabase)("create_order", () => {
  it("creates the order and its lines, priced from the catalog", async () => {
    const result = await callTool(erin.accessToken, "create_order", {
      customer: "harbor lane café",
      items: [
        { product: "widget", quantity: 3 },
        { product: "Gadget", quantity: 2 },
      ],
      order_date: "2026-06-15",
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toEqual({
      order_number: "SO-1001",
      order_date: "2026-06-15",
      customer: "Harbor Lane Café",
      lines: [
        { product: "Gadget", quantity: 2, unit_price: 25.5, line_total: 51 },
        { product: "Widget", quantity: 3, unit_price: 10, line_total: 30 },
      ],
      total: 81,
      note: null,
    });

    // What is really stored, read as the owner.
    const stored = await ownerRows(
      `select o.order_number, to_char(o.order_date, 'YYYY-MM-DD') as order_date, c.email, p.name, oi.quantity, oi.unit_price::float8 as unit_price
         from orders o
         join customers c    on c.org_id = o.org_id and c.customer_id = o.customer_id
         join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         join products p     on p.org_id = oi.org_id and p.product_id = oi.product_id
        where o.org_id = $1 and o.order_number = 'SO-1001'
        order by p.name`,
      [erin.orgId],
    );
    expect(stored).toEqual([
      { order_number: "SO-1001", order_date: "2026-06-15", email: "buyer@harborlane.test", name: "Gadget", quantity: 2, unit_price: 25.5 },
      { order_number: "SO-1001", order_date: "2026-06-15", email: "buyer@harborlane.test", name: "Widget", quantity: 3, unit_price: 10 },
    ]);
  });

  it("finds the customer by email, numbers orders in sequence, and shows up in list_orders", async () => {
    const result = await callTool(erin.accessToken, "create_order", {
      customer: "ORDERS@northwind.test",
      items: [{ product: "Sprocket", quantity: 10 }],
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ order_number: "SO-1002", customer: "Northwind Deli", total: 42.5 });

    const listed = await callTool(erin.accessToken, "list_orders", { customer: "northwind" });
    expect((listed.structuredContent?.orders as { order_number: string }[]).map((o) => o.order_number)).toContain("SO-1002");
  });

  it("copies the price of the day: a later catalog change leaves past orders alone", async () => {
    await asOwner([{ text: "update products set catalog_price = 12.00 where org_id = $1 and name = 'Widget'", params: [erin.orgId] }]);
    const result = await callTool(erin.accessToken, "create_order", { customer: "Harbor Lane Café", items: [{ product: "Widget", quantity: 1 }] });
    expect(result.structuredContent).toMatchObject({ lines: [{ product: "Widget", unit_price: 12 }], total: 12 });

    const first = await ownerRows(
      `select oi.unit_price::float8 as unit_price
         from order_items oi join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
         join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
        where o.org_id = $1 and o.order_number = 'SO-1001' and p.name = 'Widget'`,
      [erin.orgId],
    );
    expect(first).toEqual([{ unit_price: 10 }]);
  });

  it("rolls back the order when a later step fails: no order without its lines", async () => {
    const before = await orderCount(erin.orgId);
    const tenant = { userId: "test-user", orgId: erin.orgId, role: "admin" as const, tier: "shared" as const, dbBinding: null, requestId: crypto.randomUUID() };
    await expect(
      forTenant(tenant, "write", async (tx) => {
        await createOrder(tx, { customer: "Harbor Lane Café", items: [{ product: "Widget", quantity: 1 }] });
        throw new Error("something failed after the order and its lines were inserted");
      }),
    ).rejects.toThrow("something failed");
    expect(await orderCount(erin.orgId)).toBe(before);
  });

  it("refuses unknown products, naming them, and saves nothing", async () => {
    const before = await orderCount(erin.orgId);
    const result = await callTool(erin.accessToken, "create_order", {
      customer: "Harbor Lane Café",
      items: [
        { product: "Widget", quantity: 1 },
        { product: "Flux Capacitor", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('No product named "Flux Capacitor"');
    expect(await orderCount(erin.orgId)).toBe(before);
  });

  it("refuses a product listed twice, a future date and an unknown customer, with the fix in the message", async () => {
    const twice = await callTool(erin.accessToken, "create_order", {
      customer: "Harbor Lane Café",
      items: [
        { product: "Widget", quantity: 1 },
        { product: "WIDGET", quantity: 2 },
      ],
    });
    expect(twice.isError).toBe(true);
    expect(twice.content[0]?.text).toContain("add up its quantities");

    const future = await callTool(erin.accessToken, "create_order", {
      customer: "Harbor Lane Café",
      items: [{ product: "Widget", quantity: 1 }],
      order_date: "2999-01-01",
    });
    expect(future.isError).toBe(true);
    expect(future.content[0]?.text).toContain("is in the future");

    const nobody = await callTool(erin.accessToken, "create_order", { customer: "Acme Corp", items: [{ product: "Widget", quantity: 1 }] });
    expect(nobody.isError).toBe(true);
    expect(nobody.content[0]?.text).toContain("can't create new customers");
  });

  it("refuses input outside the schema: no items, zero or fractional quantities", async () => {
    const cases: [unknown[], string][] = [
      [[], "items"],
      [[{ product: "Widget", quantity: 0 }], "items.0.quantity"],
      [[{ product: "Widget", quantity: 1.5 }], "items.0.quantity"],
    ];
    for (const [items, field] of cases) {
      const result = await callTool(erin.accessToken, "create_order", { customer: "Harbor Lane Café", items });
      // The SDK checks the schema and answers with a tool error naming the
      // field, which the model can read and fix: never an order.
      expect(result.isError, JSON.stringify(items)).toBe(true);
      expect(result.content[0]?.text).toContain(`Input validation error`);
      expect(result.content[0]?.text).toContain(field);
    }
  });

  it("can't order for another company's customer, and says so in the same words as for a missing one", async () => {
    const before = await orderCount(erin.orgId);
    const erinsCustomer = await callTool(frank.accessToken, "create_order", {
      customer: "Harbor Lane Café",
      items: [{ product: "Widget", quantity: 1 }],
    });
    const missingCustomer = await callTool(frank.accessToken, "create_order", {
      customer: "Nobody At All",
      items: [{ product: "Widget", quantity: 1 }],
    });
    expect(erinsCustomer.isError).toBe(true);
    // Same message apart from the name echoed back: nothing says "exists, but not yours".
    expect(erinsCustomer.content[0]?.text.replace("Harbor Lane Café", "X")).toBe(missingCustomer.content[0]?.text.replace("Nobody At All", "X"));
    expect(await orderCount(erin.orgId)).toBe(before);
    expect(await orderCount(frank.orgId)).toBe(0);
  });
});
