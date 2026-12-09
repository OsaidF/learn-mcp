// The migration runner, shared by npm run db:migrate (one database) and
// npm run db:migrate:all (every tenant database), so both apply migrations in
// exactly the same way: the numbered SQL files in db/migrations/, once each
// and in order (book lesson 19.6), recorded in public.schema_migrations.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const { Client } = pg;

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "..", "db", "migrations");
// Files must look like 0001_create_something.sql, so their order is their name.
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

type Applied = { name: string; checksum: string; applied_at: Date };

/**
 * Applies every pending migration to one database (or, with statusOnly, lists
 * applied and pending ones and changes nothing). Throws on any failure: the
 * failing file is rolled back and nothing after it runs.
 */
export async function migrate(url: string, { statusOnly = false, log = console.log } = {}): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const badName = files.find((name) => !FILE_NAME.test(name));
  if (badName) throw new Error(`${badName} doesn't match NNNN_name.sql (lowercase, underscores). Rename it so the order is clear.`);

  // One real connection (pg, node-postgres) to the direct endpoint, because a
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
    if (missing.length > 0) log(`warning: applied but no longer in db/migrations/: ${missing.join(", ")}`);

    if (statusOnly) {
      for (const row of rows) log(`applied  ${row.name}  (${row.applied_at.toISOString()})`);
      for (const file of pending) log(`pending  ${file.name}`);
      if (rows.length === 0 && pending.length === 0) log("No migrations yet.");
      return;
    }
    if (pending.length === 0) {
      log(`Up to date: ${rows.length} migration(s) already applied.`);
      return;
    }
    for (const file of pending) {
      // The file and its schema_migrations row commit together, or not at all.
      await client.query("begin");
      try {
        await client.query(file.sql);
        await client.query("insert into public.schema_migrations (name, checksum) values ($1, $2)", [file.name, file.checksum]);
        await client.query("commit");
        log(`applied  ${file.name}`);
      } catch (error) {
        await client.query("rollback");
        throw new Error(`${file.name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await client.end();
  }
}
