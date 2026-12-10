// Moves a company between isolation tiers in the tenants catalog (D1). An
// operator task, never a tool: no model or MCP client can change where a
// company's data lives.
//
//   npm run tenant:set-tier -- <orgId> enterprise TENANT_DB_RETAILER [--remote]
//   npm run tenant:set-tier -- <orgId> shared [--remote]
//   npm run tenant:set-tier:staging -- ... --remote      (or :production)
//
// Without --remote it changes the local D1 that wrangler dev uses. With it,
// the environment's auth D1 (AUTH_DB_NAME and WRANGLER_ENV in the env file).
//
// This changes ROUTING only: from the company's next call, its tools read and
// write the other database. It does not copy any data. Copy (or load) the
// company's rows into the target database first, check them, and only then
// switch, or the company will see an empty database.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AUTH_DB, ENVIRONMENT, WRANGLER_ENV_ARGS } from "./lib/target.ts";

const [orgId, tier, binding] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const remote = process.argv.includes("--remote");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// Strict shapes, because the values go into a SQL command below.
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) fail("Usage: npm run tenant:set-tier -- <orgId> shared|enterprise [TENANT_DB_<NAME>] [--remote]");
if (tier !== "shared" && tier !== "enterprise") fail('The tier must be "shared" or "enterprise".');
if (tier === "shared" && binding) fail("A shared-tier company doesn't name a database binding.");
if (tier === "enterprise") {
  if (!binding || !/^TENANT_DB_[A-Z0-9_]+$/.test(binding)) fail("An enterprise company needs its TENANT_DB_<NAME> binding.");
  const wrangler = await readFile(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
  if (!wrangler.includes(`"binding": "${binding}"`)) fail(`${binding} isn't a Hyperdrive binding in wrangler.jsonc. Add and deploy it first.`);
}

const sql =
  `update tenants set tier = '${tier}', db_binding = ${tier === "enterprise" ? `'${binding}'` : "null"}, ` +
  `updated_at = unixepoch() * 1000 where org_id = '${orgId}'`;

// Run Wrangler's own script with Node (no shell), so nothing here is re-parsed.
const wranglerBin = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const output = execFileSync(
  process.execPath,
  [wranglerBin, "d1", "execute", AUTH_DB, ...WRANGLER_ENV_ARGS, remote ? "--remote" : "--local", "--json", "--command", sql],
  { encoding: "utf8" },
);
const changes = (JSON.parse(output) as { meta?: { changes?: number } }[])[0]?.meta?.changes ?? 0;
if (changes !== 1) fail(`No company ${orgId} in the ${remote ? ENVIRONMENT : "local"} tenants catalog. Nothing changed.`);
console.log(`${orgId} is now ${tier}${binding ? ` (${binding})` : ""} in the ${remote ? ENVIRONMENT : "local"} catalog, from its next call.`);
