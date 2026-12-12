// Applies the same numbered migrations (db/migrations/) to EVERY tenant
// database: the shared one, then each enterprise company's own database.
//
//   npm run db:migrate:all            apply pending files everywhere
//   npm run db:migrate:all -- --status list each database's state, change nothing
//
// Which databases (owner role, direct endpoint), from .env or the environment:
//   MIGRATION_DATABASE_URL           the shared database (the dev branch locally)
//   TENANT_DB_<NAME>_MIGRATION_URL   one per dedicated database, where
//                                    TENANT_DB_<NAME> is its Hyperdrive binding
//
// Every TENANT_DB_* Hyperdrive binding in wrangler.jsonc must have a URL, so
// no tenant's database can be skipped by forgetting it: a missing one stops
// the run before anything is applied. The run also stops at the first
// database that fails, so you fix it before the others move further ahead.
// Re-running is safe: applied files are skipped everywhere.
//
// For production, set the same variables to the production branches' owner
// URLs for this one command (a variable already in the environment wins over .env).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { migrate } from "./lib/migrations.ts";

const statusOnly = process.argv.includes("--status");

const sharedUrl = process.env.MIGRATION_DATABASE_URL;
if (!sharedUrl) {
  console.error("MIGRATION_DATABASE_URL (the shared database) is not set. Add it to .env.");
  process.exit(1);
}

// The dedicated databases this Worker routes to, from its own config.
const wrangler = await readFile(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
const bindings = [...new Set([...wrangler.matchAll(/"binding"\s*:\s*"(TENANT_DB_[A-Z0-9_]+)"/g)].map((m) => m[1]!))].sort();

const missing = bindings.filter((binding) => !process.env[`${binding}_MIGRATION_URL`]);
if (missing.length > 0) {
  console.error(
    `No migration URL for: ${missing.map((b) => `${b}_MIGRATION_URL`).join(", ")}. ` +
      "Every dedicated database in wrangler.jsonc must be migrated with the others. Nothing was applied.",
  );
  process.exit(1);
}

const targets = [
  { name: "shared (HYPERDRIVE)", url: sharedUrl },
  ...bindings.map((binding) => ({ name: `dedicated (${binding})`, url: process.env[`${binding}_MIGRATION_URL`]! })),
];

for (const target of targets) {
  const host = new URL(target.url).hostname;
  console.log(`\n== ${target.name}: ${host}`);
  try {
    await migrate(target.url, { statusOnly, log: (line) => console.log(`   ${line}`) });
  } catch (error) {
    console.error(`   ${error instanceof Error ? error.message : error}`);
    console.error(`Stopped at ${target.name}. Databases after it were not touched.`);
    process.exit(1);
  }
}
console.log(`\n${statusOnly ? "Checked" : "Migrated"} ${targets.length} tenant database(s).`);
