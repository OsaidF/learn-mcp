// Sets up the throwaway Postgres that CI runs the tests against (step 17,
// .github/workflows/step-17-tests.yml). Never point it at Neon: it creates
// roles and databases. It refuses to run unless CI_SUPERUSER_URL is set and
// points at localhost.
//
//   CI_SUPERUSER_URL=postgres://postgres:<pw>@localhost:5432/postgres node scripts/ci-databases.ts
//
// What it makes, to look like Neon as far as the tests can tell:
//   stockroom_owner  the owner role, like Neon's neondb_owner: LOGIN,
//                    CREATEROLE and BYPASSRLS (Neon's owner bypasses
//                    row-level security, migration 0006, and the tests' setup
//                    relies on it to seed many companies), but NOT a superuser:
//                    a superuser also ignores REVOKE, so the tests that the
//                    owner can't TRUNCATE audit_log would mean nothing.
//   stockroom        the shared database        (MIGRATION_DATABASE_URL)
//   retailer         the enterprise company's    (TENANT_DB_RETAILER_MIGRATION_URL)
// Then it installs pgvector in both (an extension needs the superuser here;
// Neon lets its owner do it), applies every migration to both databases as
// the owner (scripts/migrate-all.ts), and lets the connector role
// stockroom_app (created NOLOGIN by migration 0005) log in with a CI-only
// password, as `npm run db:connector-login` does on Neon.
import { execFileSync } from "node:child_process";
import pg from "pg";

const superuserUrl = process.env.CI_SUPERUSER_URL;
if (!superuserUrl) throw new Error("Set CI_SUPERUSER_URL to the throwaway Postgres's superuser URL.");
const url = new URL(superuserUrl);
if (!["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error("ci-databases.ts only sets up a local throwaway Postgres.");

const OWNER_PASSWORD = "ci-owner-only";
const CONNECTOR_PASSWORD = "ci-connector-only";
const at = (user: string, password: string, database: string) => {
  const u = new URL(superuserUrl);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  return u.toString();
};

async function asSuperuser(database: string, statements: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: at(url.username, decodeURIComponent(url.password), database) });
  await client.connect();
  try {
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.end();
  }
}

await asSuperuser("postgres", [
  `do $$ begin
     if not exists (select 1 from pg_roles where rolname = 'stockroom_owner') then
       create role stockroom_owner login createrole password '${OWNER_PASSWORD}';
     end if;
   end $$`,
  // Separate, so a role left by an earlier run of this script gets it too.
  "alter role stockroom_owner bypassrls",
]);
for (const database of ["stockroom", "retailer"]) {
  const exists = await (async () => {
    const client = new pg.Client({ connectionString: superuserUrl });
    await client.connect();
    try {
      return (await client.query("select 1 from pg_database where datname = $1", [database])).rowCount === 1;
    } finally {
      await client.end();
    }
  })();
  if (!exists) await asSuperuser("postgres", [`create database ${database} owner stockroom_owner`]);
  await asSuperuser(database, ["create extension if not exists vector"]);
}

const migrationEnv = {
  ...process.env,
  MIGRATION_DATABASE_URL: at("stockroom_owner", OWNER_PASSWORD, "stockroom"),
  TENANT_DB_RETAILER_MIGRATION_URL: at("stockroom_owner", OWNER_PASSWORD, "retailer"),
};
execFileSync(process.execPath, ["scripts/migrate-all.ts"], { stdio: "inherit", env: migrationEnv });

// The connector role is per cluster, so one password serves both databases.
const owner = new pg.Client({ connectionString: migrationEnv.MIGRATION_DATABASE_URL });
await owner.connect();
try {
  await owner.query(`alter role stockroom_app with login password '${CONNECTOR_PASSWORD}'`);
} finally {
  await owner.end();
}

console.log("CI databases ready. Settings for the tests:");
console.log(`  MIGRATION_DATABASE_URL=${migrationEnv.MIGRATION_DATABASE_URL}`);
console.log(`  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${at("stockroom_app", CONNECTOR_PASSWORD, "stockroom")}`);
console.log(`  TENANT_DB_RETAILER_MIGRATION_URL=${migrationEnv.TENANT_DB_RETAILER_MIGRATION_URL}`);
console.log(`  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_RETAILER=${at("stockroom_app", CONNECTOR_PASSWORD, "retailer")}`);
