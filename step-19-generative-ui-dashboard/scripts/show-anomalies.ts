// Shows the three anomalies of the flat spreadsheet (staging.flat_sales) with
// real queries: update, insert and delete. Each prints its SQL and its result.
//
//   npm run db:anomalies
//
// Everything runs in one transaction that is rolled back at the end, so the
// updates and deletes below never change your database. Run it as often as
// you like.
import pg from "pg";

const { Client } = pg;

type Step = { say: string; sql: string; expectError?: boolean };

const sections: { title: string; why: string; steps: Step[] }[] = [
  {
    title: "1. UPDATE ANOMALY: one fact, stored on many rows, changed on only some",
    why:
      "A customer's city is a fact about the customer, but the spreadsheet stores it on every order line. " +
      "When Harbor Lane Café moved, only the new rows said so.",
    steps: [
      {
        say: "Already in the data: the same customer with two cities.",
        sql: `select customer_name, customer_city, count(*) as rows,
       to_char(min(order_date), 'YYYY-MM-DD') as first_order,
       to_char(max(order_date), 'YYYY-MM-DD') as last_order
  from staging.flat_sales
 where customer_name = 'Harbor Lane Café'
 group by customer_name, customer_city
 order by first_order`,
      },
      {
        say: "And the same product under two categories.",
        sql: `select product_name, product_category, count(*) as rows
  from staging.flat_sales
 where product_name = 'Oat Milk 1L (6-pack)'
 group by product_name, product_category`,
      },
      {
        say: "How it happens: Harbor Lane changes its email, and someone fixes only this month's rows.",
        sql: `update staging.flat_sales
   set customer_email = 'accounts@harborlanecafe.com'
 where customer_name = 'Harbor Lane Café'
   and order_date >= date '2026-11-01'`,
      },
      {
        say: "Now the spreadsheet holds two emails for one customer. Which one is right? The table can't say.",
        sql: `select customer_email, count(*) as rows
  from staging.flat_sales
 where customer_name = 'Harbor Lane Café'
 group by customer_email`,
      },
    ],
  },
  {
    title: "2. INSERT ANOMALY: you can't record a fact until an unrelated fact exists",
    why:
      "Stockroom's demo company starts selling Matcha Powder. Nobody has bought it yet, " +
      "but a row here must be an order line, so there is nowhere to put the product.",
    steps: [
      {
        say: "Try to add the product on its own:",
        sql: `insert into staging.flat_sales (product_name, product_category, unit_price)
values ('Matcha Powder 500g', 'Tea', '29.00')`,
        expectError: true,
      },
      {
        say: "The only way in is a fake sale, which then pollutes every total and count of orders:",
        sql: `insert into staging.flat_sales
  (row_number, org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
values (100000, 'demo-company', 'NOT-A-SALE', current_date, '(none)', '(none)', '(none)',
        'Matcha Powder 500g', 'Tea', '29.00', '0')`,
      },
      {
        say: "The fake row is now counted as an order and a customer:",
        sql: `select count(distinct order_number) as orders, count(distinct customer_name) as customers
  from staging.flat_sales`,
      },
    ],
  },
  {
    title: "3. DELETE ANOMALY: deleting one fact loses another",
    why:
      "Copper Kettle Bistro ordered once (SO-1104), and the bulk pallet of cups sold once (SO-1251). " +
      "Those order lines are the only place the spreadsheet remembers them.",
    steps: [
      {
        say: "Before: what the spreadsheet knows about them.",
        sql: `select order_number, customer_name, customer_email, customer_city, product_name, unit_price
  from staging.flat_sales
 where customer_name = 'Copper Kettle Bistro'
    or product_name = 'Bulk Pallet of Cups (5000)'`,
      },
      {
        say: "Both orders are cancelled, so their lines are deleted:",
        sql: `delete from staging.flat_sales
 where order_number in ('SO-1104', 'SO-1251')`,
      },
      {
        say: "After: the customer's contact details and the product's catalog price are gone too.",
        sql: `select (select count(*) from staging.flat_sales
          where customer_name = 'Copper Kettle Bistro')       as copper_kettle_rows,
       (select count(*) from staging.flat_sales
          where product_name = 'Bulk Pallet of Cups (5000)')  as pallet_rows,
       (select count(distinct customer_name)
          from staging.flat_sales where order_number <> 'NOT-A-SALE') as customers_known,
       (select count(distinct product_name)
          from staging.flat_sales
         where product_name not like '%;%' and order_number <> 'NOT-A-SALE') as products_known`,
      },
    ],
  },
];

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Add the branch's owner (direct) connection string to the env file (.env, .env.staging or .env.production).");
  process.exit(1);
}

const client = new Client({ connectionString: url });
await client.connect();
try {
  await client.query("begin");
  for (const section of sections) {
    console.log(`\n${"=".repeat(78)}\n${section.title}\n${section.why}\n`);
    for (const step of section.steps) {
      console.log(`-- ${step.say}\n${step.sql};`);
      // A savepoint lets the transaction carry on after a statement fails.
      await client.query("savepoint step");
      try {
        const result = await client.query(step.sql);
        if (result.rows.length > 0) console.table(result.rows);
        else console.log(`(${result.command.toLowerCase()}: ${result.rowCount ?? 0} row(s))`);
        if (step.expectError) console.log("Expected an error here, but the statement succeeded.");
      } catch (error) {
        await client.query("rollback to savepoint step");
        const message = error instanceof Error ? error.message : String(error);
        console.log(`${step.expectError ? "ERROR (expected)" : "ERROR"}: ${message}`);
        if (!step.expectError) process.exitCode = 1;
      }
      console.log();
    }
  }
} finally {
  // Undo every change above: the demo never alters the database.
  await client.query("rollback");
  await client.end();
}
console.log("Rolled back: staging.flat_sales is unchanged.");
