// Applies the numbered SQL files in db/migrations/ to a Neon database, once
// each and in order (book lesson 19.6), and records which ones ran.
//
//   npm run db:migrate    apply every file not applied yet
//   npm run db:status     list applied and pending files, change nothing
//
// The database comes from MIGRATION_DATABASE_URL, which the npm scripts load
// from .dev.vars (your step-05-dev branch). To migrate another branch, set
// MIGRATION_DATABASE_URL to that branch's direct (unpooled) connection string.
//
// Runs on Node 26 directly: Node strips the TypeScript types, no build step.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@neondatabase/serverless";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");
// Files must look like 0001_create_something.sql, so their order is their name.
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

type Applied = { name: string; checksum: string; applied_at: Date };

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Add your step-05-dev branch's direct connection string to .dev.vars.");
  process.exit(1);
}
const statusOnly = process.argv.includes("--status");

const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
const badName = files.find((name) => !FILE_NAME.test(name));
if (badName) {
  console.error(`${badName} doesn't match NNNN_name.sql (lowercase, underscores). Rename it so the order is clear.`);
  process.exit(1);
}

// A WebSocket connection (not the one-query-per-request HTTP mode) because a
// migration needs a real transaction around several statements.
const client = new Client({ connectionString: url });
await client.connect();

try {
  // Stops two runs at once (two terminals, a CI job) from applying the same
  // file twice. Released automatically when the connection closes.
  await client.query("select pg_advisory_lock(hashtext('learn-mcp schema_migrations'))");

  await client.query(`
    create table if not exists public.schema_migrations (
      name       text primary key,
      checksum   text not null,
      applied_at timestamptz not null default now()
    )`);
  const { rows } = await client.query<Applied>("select name, checksum, applied_at from public.schema_migrations order by name");
  const applied = new Map(rows.map((row) => [row.name, row]));

  // An applied migration is history: editing it would leave databases that ran
  // the old version different from new ones. Change the schema in a new file.
  const pending: { name: string; sql: string; checksum: string }[] = [];
  for (const name of files) {
    const sql = await readFile(join(MIGRATIONS_DIR, name), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const done = applied.get(name);
    if (done && done.checksum !== checksum) {
      throw new Error(`${name} was changed after it was applied. Put the change in a new migration instead.`);
    }
    if (!done) pending.push({ name, sql, checksum });
  }
  const missing = [...applied.keys()].filter((name) => !files.includes(name));
  if (missing.length > 0) console.warn(`Applied but no longer in db/migrations/: ${missing.join(", ")}`);

  if (statusOnly) {
    for (const row of rows) console.log(`applied  ${row.name}  (${row.applied_at.toISOString()})`);
    for (const file of pending) console.log(`pending  ${file.name}`);
    if (rows.length === 0 && pending.length === 0) console.log("No migrations yet.");
  } else if (pending.length === 0) {
    console.log(`Up to date: ${rows.length} migration(s) already applied.`);
  } else {
    for (const file of pending) {
      // The file and its schema_migrations row commit together, or not at all.
      await client.query("begin");
      try {
        await client.query(file.sql);
        await client.query("insert into public.schema_migrations (name, checksum) values ($1, $2)", [file.name, file.checksum]);
        await client.query("commit");
        console.log(`applied  ${file.name}`);
      } catch (error) {
        await client.query("rollback");
        throw new Error(`${file.name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
