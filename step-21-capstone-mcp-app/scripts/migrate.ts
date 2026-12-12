// Applies the numbered SQL files in db/migrations/ to ONE Neon database.
//
//   npm run db:migrate    apply every file not applied yet
//   npm run db:status     list applied and pending files, change nothing
//
// The database comes from MIGRATION_DATABASE_URL, which the npm scripts load
// from the env file (.env: the dev branch; :staging and :production scripts use .env.staging and .env.production). To migrate another branch, set
// MIGRATION_DATABASE_URL to that branch's direct (unpooled) connection string.
// To migrate every tenant database (shared and dedicated), use
// npm run db:migrate:all instead.
//
// Runs on Node 26 directly: Node strips the TypeScript types, no build step.
import { migrate } from "./lib/migrations.ts";

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Add the branch's owner (direct) connection string to the env file (.env, .env.staging or .env.production).");
  process.exit(1);
}

try {
  await migrate(url, { statusOnly: process.argv.includes("--status") });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
