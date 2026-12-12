// Puts the STAGING eval company back to the plain Northwind sample, between
// manual eval runs (evals/MANUAL-RUN.md):
//
//   npm run evals:reset
//
// Deletes the eval company's inventory rows (orders, movements, imports,
// events, products, suppliers, settings, playbook), then seeds the sample again. Only
// the company in .env.evals, only on staging: it refuses any other
// environment, and the eval company must be named "Stockroom Eval". The audit
// log is append-only and is left alone.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";
import { sampleStatements } from "./lib/samples.ts";
import { AUTH_DB, ENVIRONMENT, WRANGLER_ENV_ARGS } from "./lib/target.ts";
import { fail, readEvalSettings } from "./lib/eval-client.ts";

// Children before parents, so no foreign key stops a delete.
const TABLES = [
  "import_row_errors",
  "import_batches",
  "imports",
  "stock_movements",
  "purchase_order_lines",
  "purchase_orders",
  "supplier_products",
  "products",
  "suppliers",
  "company_settings",
  "company_playbook",
  "events",
  "event_subscriptions",
];

if (ENVIRONMENT !== "staging") fail("evals:reset runs on staging only.");
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) fail("MIGRATION_DATABASE_URL is not set in .env.staging.");
const { EVAL_ORG_ID: orgId } = readEvalSettings();
if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) fail("Unexpected EVAL_ORG_ID in .env.evals.");

// The company must really be the eval company, so a wrong .env.evals can't empty a real one.
const wrangler = join("node_modules", "wrangler", "bin", "wrangler.js");
const out = execFileSync(
  process.execPath,
  [wrangler, "d1", "execute", AUTH_DB, ...WRANGLER_ENV_ARGS, "--remote", "--json", "--command", `select name from organization where id = '${orgId}'`],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const name = (JSON.parse(out.slice(out.indexOf("["))) as { results: { name: string }[] }[])[0]?.results[0]?.name;
if (name !== "Stockroom Eval") fail(`Company ${orgId} is ${JSON.stringify(name)}, not "Stockroom Eval". Nothing was changed.`);

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("begin");
  for (const table of TABLES) await client.query(`delete from ${table} where org_id = $1`, [orgId]);
  for (const { text, params } of sampleStatements(orgId, "northwind")) await client.query(text, params);
  await client.query("commit");
  // The Worker caches settings and the playbook in KV for up to 5 minutes;
  // clear both so the reset shows at once instead of after the cache expires.
  for (const part of ["settings", "playbook"]) {
    execFileSync(
      process.execPath,
      [wrangler, "kv", "key", "delete", `org:${orgId}:${part}`, "--binding", "TENANT_KV", ...WRANGLER_ENV_ARGS, "--remote"],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  }
  console.log(`Reset the eval company ${orgId} on staging to the Northwind sample.`);
} catch (error) {
  await client.query("rollback").catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
