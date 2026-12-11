// Copies the demo company's sales data into your own company, so the account
// you sign in with sees it through the MCP tools.
//
//   npm run db:seed -- <your-org-id>
//   npm run db:seed -- <your-org-id> --from <source-org-id>   copy another company instead (npm run evals:setup uses this)
//
// Your org ID is the "orgId" the whoami tool returns once you're connected.
// The script copies the spreadsheet (staging.flat_sales) and the normalized
// tables, matching rows by their natural keys (category and product names,
// customer emails, order numbers) because each company's rows get their own
// generated IDs. Running it again adds nothing: rows that already exist are
// skipped (ON CONFLICT DO NOTHING).
import pg from "pg";

const { Client } = pg;

const DEMO_ORG = "demo-company";
// Better Auth organization IDs are short random strings; refuse anything else
// so a typo can't create a company called "--help".
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

const target = process.argv[2];
// The company to copy from: the demo company unless --from names another.
const fromIndex = process.argv.indexOf("--from");
const source = fromIndex > 0 ? process.argv[fromIndex + 1] : DEMO_ORG;
if (!target || !ORG_ID.test(target) || target === DEMO_ORG || !source || (source !== DEMO_ORG && !ORG_ID.test(source)) || source === target) {
  console.error("Usage: npm run db:seed -- <your-org-id> [--from <source-org-id>]   (ask the whoami tool for your orgId)");
  process.exit(1);
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Add your branch's direct connection string to .env.");
  process.exit(1);
}

// $1 is always your company, $2 the demo company. Each statement maps the demo
// rows' IDs to your company's IDs through the natural keys.
const steps: { table: string; sql: string }[] = [
  {
    table: "staging.flat_sales",
    sql: `insert into staging.flat_sales
            (org_id, row_number, order_number, order_date, customer_name, customer_email, customer_city,
             product_name, product_category, unit_price, quantity)
          select $1, row_number, order_number, order_date, customer_name, customer_email, customer_city,
                 product_name, product_category, unit_price, quantity
          from staging.flat_sales where org_id = $2
          on conflict (org_id, row_number) do nothing`,
  },
  {
    table: "categories",
    sql: `insert into categories (org_id, name)
          select $1, name from categories where org_id = $2 order by category_id
          on conflict (org_id, name) do nothing`,
  },
  {
    table: "customers",
    sql: `insert into customers (org_id, name, email, city)
          select $1, name, email, city from customers where org_id = $2 order by customer_id
          on conflict (org_id, email) do nothing`,
  },
  {
    table: "products",
    sql: `insert into products (org_id, category_id, name, catalog_price)
          select $1, mine.category_id, demo.name, demo.catalog_price
          from products demo
          join categories demo_c on demo_c.org_id = demo.org_id and demo_c.category_id = demo.category_id
          join categories mine   on mine.org_id = $1 and mine.name = demo_c.name
          where demo.org_id = $2
          order by demo.product_id
          on conflict (org_id, name) do nothing`,
  },
  {
    table: "orders",
    sql: `insert into orders (org_id, order_number, customer_id, order_date)
          select $1, demo.order_number, mine.customer_id, demo.order_date
          from orders demo
          join customers demo_c on demo_c.org_id = demo.org_id and demo_c.customer_id = demo.customer_id
          join customers mine   on mine.org_id = $1 and mine.email = demo_c.email
          where demo.org_id = $2
          order by demo.order_id
          on conflict (org_id, order_number) do nothing`,
  },
  {
    table: "order_items",
    sql: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
          select $1, my_o.order_id, my_p.product_id, demo.quantity, demo.unit_price
          from order_items demo
          join orders   demo_o on demo_o.org_id = demo.org_id and demo_o.order_id = demo.order_id
          join products demo_p on demo_p.org_id = demo.org_id and demo_p.product_id = demo.product_id
          join orders   my_o   on my_o.org_id = $1 and my_o.order_number = demo_o.order_number
          join products my_p   on my_p.org_id = $1 and my_p.name = demo_p.name
          where demo.org_id = $2
          on conflict (org_id, order_id, product_id) do nothing`,
  },
];

const client = new Client({ connectionString: url });
await client.connect();
try {
  // All or nothing: a failure halfway leaves your company as it was.
  await client.query("begin");
  for (const step of steps) {
    const result = await client.query(step.sql, [target, source]);
    console.log(`${step.table.padEnd(20)} ${result.rowCount ?? 0} row(s) added`);
  }
  await client.query("commit");
  console.log(`Done: ${target} now has the demo sales data.`);
} catch (error) {
  await client.query("rollback");
  console.error(`Nothing was copied: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
