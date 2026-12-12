// Sets up the eval company on a DEPLOYED server (staging by default):
//
//   npm run evals:setup                 staging (.env.staging)
//   npm run evals:setup:production      production (.env.production; move .env.evals aside
//                                       first, then rename the result .env.evals.production), for the
//                                       manual run whose screenshots you submit
//
// 1. Signs up three test accounts on the server, exactly as a person would:
//    an owner, a manager and a staff member. The owner's personal company is
//    renamed "Stockroom Eval"; the manager and staff member join it with those
//    roles. Passwords are random and go to .env.evals (Git ignores it).
// 2. Seeds the Northwind Hardware sample (USD: fasteners, electrical, tools,
//    with PO-1001 part-received and PO-1002 waiting for approval) into the
//    eval company, so the prompts in evals/tool-choice.json find real SKUs,
//    suppliers and purchase orders. Every write the evals make lands there.
// 3. Checks each account connects and has the right role.
//
// Running it again reuses the accounts in .env.evals and only adds sample rows
// that aren't there yet. Needs the env file's MIGRATION_DATABASE_URL (owner URL
// of that environment's branch), AUTH_DB_NAME, WRANGLER_ENV and EVAL_SERVER_URL,
// and wrangler logged in to the account the Worker is on.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { sampleStatements } from "./lib/samples.ts";
import { AUTH_DB, WRANGLER_ENV_ARGS } from "./lib/target.ts";
import { type EvalSettings, EVALS_ENV, accessToken, fail, mcp, readEnvFile, readEvalSettings, serverUrl, signUp, writeEvalSettings } from "./lib/eval-client.ts";

const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** A query on the REMOTE auth D1, through wrangler, returning its rows. Values are made here, never typed by a user. */
function d1<T>(sql: string): T[] {
  // Wrangler's own script run by Node, not through a shell, so the SQL stays one argument on every OS.
  const wrangler = join("node_modules", "wrangler", "bin", "wrangler.js");
  const out = execFileSync(process.execPath, [wrangler, "d1", "execute", AUTH_DB, ...WRANGLER_ENV_ARGS, "--remote", "--json", "--command", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const parsed = JSON.parse(out.slice(out.indexOf("["))) as { results: T[] }[];
  return parsed[0]?.results ?? [];
}

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;

// The owner is kept too, so the eval company can be cleaned up or its plan changed by hand.
type Settings = EvalSettings & { EVAL_OWNER_EMAIL: string; EVAL_OWNER_PASSWORD: string };

async function createAccounts(base: string): Promise<Settings> {
  const tag = randomBytes(4).toString("hex");
  const account = (who: string) => ({ email: `eval-${who}-${tag}@example.com`, password: randomBytes(18).toString("base64url") });
  const owner = account("owner");
  const manager = account("manager");
  const staff = account("staff");

  console.log(`Signing up ${owner.email}, ${manager.email} and ${staff.email} on ${base}...`);
  await signUp(base, "Omar Siddiqui (eval owner)", owner);
  await signUp(base, "Maya Haddad (eval manager)", manager);
  await signUp(base, "Sam Ortiz (eval staff)", staff);

  const [row] = d1<{ orgId: string }>(
    `select m.organizationId as orgId from user u join member m on m.userId = u.id where u.email = ${sqlText(owner.email)} and m.role = 'owner'`,
  );
  const people = d1<{ userId: string; email: string }>(
    `select id as userId, email from user where email in (${sqlText(manager.email)}, ${sqlText(staff.email)})`,
  );
  const idOf = (email: string) => people.find((p) => p.email === email)?.userId ?? "";
  if (!row || !idOf(manager.email) || !idOf(staff.email)) fail("The new accounts aren't in the auth database. Is wrangler logged in to the account the Worker runs on?");
  if (![row.orgId, idOf(manager.email), idOf(staff.email)].every((id) => ORG_ID.test(id))) fail("Unexpected ID format from the auth database.");

  // The owner's personal company becomes the eval company; the others join it with their roles.
  const join = (userId: string, role: "manager" | "staff") =>
    `insert into member (id, organizationId, userId, role, createdAt) values (${sqlText(randomBytes(16).toString("hex"))}, ${sqlText(row.orgId)}, ${sqlText(userId)}, '${role}', ${Date.now()})`;
  d1(
    `update organization set name = 'Stockroom Eval', slug = 'stockroom-eval-${tag}' where id = ${sqlText(row.orgId)}; ` +
      `${join(idOf(manager.email), "manager")}; ${join(idOf(staff.email), "staff")}`,
  );

  const settings: Settings = {
    EVAL_SERVER_URL: base,
    EVAL_ORG_ID: row.orgId,
    EVAL_OWNER_EMAIL: owner.email,
    EVAL_OWNER_PASSWORD: owner.password,
    EVAL_MANAGER_EMAIL: manager.email,
    EVAL_MANAGER_PASSWORD: manager.password,
    EVAL_STAFF_EMAIL: staff.email,
    EVAL_STAFF_PASSWORD: staff.password,
  };
  writeEvalSettings(settings);
  console.log(`Saved the accounts to ${EVALS_ENV}. The eval company is ${row.orgId}.`);
  return settings;
}

async function seed(orgId: string): Promise<void> {
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    await client.query("begin");
    for (const { text, params } of sampleStatements(orgId, "northwind")) await client.query(text, params);
    await client.query("commit");
    const [counts] = (
      await client.query(
        `select (select count(*) from suppliers where org_id = $1)::int as suppliers,
                (select count(*) from products where org_id = $1)::int as products,
                (select count(*) from purchase_orders where org_id = $1)::int as purchase_orders`,
        [orgId],
      )
    ).rows;
    console.log("  Northwind sample in the eval company:", counts);
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

if (!process.env.MIGRATION_DATABASE_URL) fail("MIGRATION_DATABASE_URL is not set. Add the environment branch's owner (direct) connection string to its env file.");

const base = serverUrl();
const settings = existsSync(EVALS_ENV) ? readEvalSettings() : await createAccounts(base);
if (settings.EVAL_SERVER_URL !== base) fail(`${EVALS_ENV} is for ${settings.EVAL_SERVER_URL}, not ${base}. Move it aside to set up another environment.`);
await seed(settings.EVAL_ORG_ID);

// Every account connects like a client and lands in the eval company with the right role.
const owner = readEnvFile(EVALS_ENV);
for (const [who, email, password, role] of [
  ["owner", owner.EVAL_OWNER_EMAIL, owner.EVAL_OWNER_PASSWORD, "owner"],
  ["manager", settings.EVAL_MANAGER_EMAIL, settings.EVAL_MANAGER_PASSWORD, "manager"],
  ["staff", settings.EVAL_STAFF_EMAIL, settings.EVAL_STAFF_PASSWORD, "staff"],
] as const) {
  if (!email || !password) continue; // an older .env.evals without the owner
  const token = await accessToken(base, { email, password }, settings.EVAL_ORG_ID);
  const me = await mcp<{ structuredContent?: { orgId?: string; role?: string } }>(base, token, "tools/call", { name: "whoami", arguments: {} });
  if (me.structuredContent?.orgId !== settings.EVAL_ORG_ID || me.structuredContent?.role !== role) {
    fail(`The ${who} account connected, but whoami says ${JSON.stringify(me.structuredContent)}.`);
  }
  console.log(`  ${who}: connects as ${role} of the eval company ✓`);
}
console.log("Ready. Run npm run evals, or follow evals/MANUAL-RUN.md in claude.ai, Claude Desktop and ChatGPT.");
