// Puts one sample company's inventory into a company you can sign in to, so
// you can try the tools in Claude and ChatGPT with realistic data.
//
//   npm run db:seed -- <org-id> harbor       Harbor Foods (PKR): rice, dairy, packaging
//   npm run db:seed -- <org-id> northwind    Northwind Hardware (USD): fasteners, electrical, tools
//
// Your org ID is the "orgId" whoami returns once you're connected. Seed two
// DIFFERENT companies (one with each sample) to try tenant isolation by hand:
// connect as each and check neither sees the other's suppliers or orders.
//
// Writes as the database owner (MIGRATION_DATABASE_URL from the env file), in
// one transaction. Running it again adds nothing. Settings are only set if the
// company has none yet.
import pg from "pg";
import { SAMPLES, sampleStatements, type SampleKey } from "./lib/samples.ts";

// Better Auth organization IDs are short random strings; refuse anything else.
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

const [orgId, key] = process.argv.slice(2);
if (!orgId || !ORG_ID.test(orgId) || !key || !(key in SAMPLES)) {
  console.error("Usage: npm run db:seed -- <your-org-id> <harbor|northwind>   (ask the whoami tool for your orgId)");
  process.exit(1);
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Add your branch's owner (direct) connection string to the env file.");
  process.exit(1);
}

const sample = SAMPLES[key as SampleKey];
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("begin");
  for (const { text, params } of sampleStatements(orgId, key as SampleKey)) await client.query(text, params);
  await client.query("commit");
  const [counts] = (
    await client.query(
      `select (select count(*) from suppliers where org_id = $1)::int as suppliers,
              (select count(*) from products where org_id = $1)::int as products,
              (select count(*) from purchase_orders where org_id = $1)::int as purchase_orders,
              (select count(*) from stock_movements where org_id = $1)::int as movements`,
      [orgId],
    )
  ).rows;
  console.log(`Seeded ${sample.companyName} into ${orgId}:`, counts);
} catch (error) {
  await client.query("rollback").catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
