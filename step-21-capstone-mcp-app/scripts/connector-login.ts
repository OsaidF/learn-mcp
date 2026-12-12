// Gives the connector role (stockroom_app, created NOLOGIN by migration 0005)
// a new random password and turns on LOGIN, on one Neon branch.
//
//   npm run db:connector-login                     the branch in MIGRATION_DATABASE_URL (.env: the dev branch)
//   npm run db:connector-login -- --out <file>     write the result somewhere else
//
// To do it on another branch, set MIGRATION_DATABASE_URL to that branch's
// owner connection string for this one command (a variable already set in the
// environment wins over .env).
//
// The password never goes in a migration, a log or the terminal. The script
// writes the connector's two connection strings to a file Git ignores
// (default .env.connector), and you copy them from there, then delete it:
//   CONNECTOR_POOLED_URL  through Neon's pooler: for local development and tests
//   CONNECTOR_DIRECT_URL  no pooler: for `wrangler hyperdrive create`, because
//                         Hyperdrive is the pool, and two poolers in a row add
//                         nothing but another hop.
// Running it again sets a new password, so anything using the old one stops
// working until you update it.
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const ROLE = "stockroom_app";

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!ownerUrl) {
  console.error("MIGRATION_DATABASE_URL is not set. Add your branch's owner (direct) connection string to .env.");
  process.exit(1);
}
const outIndex = process.argv.indexOf("--out");
const outFile = outIndex > 0 ? process.argv[outIndex + 1] : ".env.connector";
if (!outFile || !outFile.startsWith(".env.")) {
  // Only names .gitignore already covers, so the password can't be committed by accident.
  console.error("--out must name a file starting with .env. (Git ignores those), e.g. .env.connector");
  process.exit(1);
}

// 32 random bytes, URL-safe, so the password needs no escaping inside a URL.
const password = randomBytes(32).toString("base64url");

const client = new Client({ connectionString: ownerUrl });
await client.connect();
try {
  const { rows } = await client.query<{ exists: boolean }>("select exists (select 1 from pg_roles where rolname = $1)", [ROLE]);
  if (!rows[0]?.exists) {
    throw new Error(`Role ${ROLE} doesn't exist on this branch yet. Run npm run db:migrate first (migration 0005 creates it).`);
  }
  // ALTER ROLE can't take a bind parameter, so format() quotes the password
  // as a SQL literal (%L) inside the database, and the result is executed.
  const { rows: statement } = await client.query<{ sql: string }>(
    "select format('alter role %I with login password %L', $1::text, $2::text) as sql",
    [ROLE, password],
  );
  await client.query(statement[0]!.sql);
} finally {
  await client.end();
}

// Same host and database as the owner's URL, with the connector's name and password.
const direct = new URL(ownerUrl);
direct.username = ROLE;
direct.password = password;
// sslmode=require is what Hyperdrive and Wrangler's local Hyperdrive expect
// for a remote database (the owner URL may say verify-full, for Node's pg).
direct.searchParams.set("sslmode", "require");
// Neon's pooled host is the endpoint ID plus "-pooler":
// ep-abc-123.c-8.us-east-2.aws.neon.tech -> ep-abc-123-pooler.c-8.us-east-2.aws.neon.tech
direct.hostname = direct.hostname.replace(/^([^.]+?)(-pooler)?\./, "$1.");
const pooled = new URL(direct);
pooled.hostname = direct.hostname.replace(/^([^.]+)\./, "$1-pooler.");

await writeFile(
  outFile,
  `# ${ROLE} on ${direct.hostname} (written by scripts/connector-login.ts). Never commit this file.\n` +
    `CONNECTOR_POOLED_URL=${pooled.toString()}\n` +
    `CONNECTOR_DIRECT_URL=${direct.toString()}\n`,
  { mode: 0o600 },
);
console.log(`${ROLE} can now log in on ${direct.hostname}. Its connection strings are in ${outFile}.`);
