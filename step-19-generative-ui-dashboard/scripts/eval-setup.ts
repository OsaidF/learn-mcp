// Sets up the eval company on your DEPLOYED staging server (step 17; from
// step 18 the staging ENVIRONMENT, learn-mcp-step-18-staging):
//
//   npm run evals:setup                      first time: accounts, company, data
//   npm run evals:setup -- --from <org-id>   copy another company's data (default: POLICY_ORG_OSAID,
//                                            which is demo-company in .env.staging)
//
// 1. Signs up two test accounts on the server, exactly as a person would:
//    a sales manager (admin) and a staff member. The manager's personal
//    company is renamed "Stockroom Eval" and the staff member is added to it
//    as a member. Their passwords are random and go to .env.evals (Git ignores it).
// 2. Copies your company's sales data into the eval company (customers,
//    products with their search descriptions, orders, policies, settings and
//    playbook), so the eval prompts find real names. The eval's writes (new
//    orders, drafts, invitations) then land in the eval company, never in yours.
// 3. Checks both accounts can connect and have the right role.
//
// Running it again reuses the accounts in .env.evals and only copies data
// that isn't there yet. Needs .env.staging (MIGRATION_DATABASE_URL, the owner
// URL of the step-18-staging branch; AUTH_DB_NAME; EVAL_SERVER_URL) and
// wrangler logged in to the account the Worker is on.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { AUTH_DB, WRANGLER_ENV_ARGS } from "./lib/target.ts";
import { type EvalSettings, EVALS_ENV, accessToken, fail, mcp, readEvalSettings, serverUrl, signUp, writeEvalSettings } from "./lib/eval-client.ts";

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

async function createAccounts(base: string): Promise<EvalSettings> {
  const tag = randomBytes(4).toString("hex");
  const manager = { email: `eval-manager-${tag}@example.com`, password: randomBytes(18).toString("base64url") };
  const staff = { email: `eval-staff-${tag}@example.com`, password: randomBytes(18).toString("base64url") };

  console.log(`Signing up ${manager.email} (manager) and ${staff.email} (staff) on ${base}...`);
  await signUp(base, "Maya Haddad (eval manager)", manager);
  await signUp(base, "Sam Ortiz (eval staff)", staff);

  const [row] = d1<{ userId: string; orgId: string }>(
    `select u.id as userId, m.organizationId as orgId from user u join member m on m.userId = u.id where u.email = ${sqlText(manager.email)}`,
  );
  const [staffRow] = d1<{ userId: string }>(`select id as userId from user where email = ${sqlText(staff.email)}`);
  if (!row || !staffRow) fail("The new accounts aren't in the auth database. Is wrangler logged in to the account the Worker runs on?");
  if (!ORG_ID.test(row.orgId) || !ORG_ID.test(staffRow.userId)) fail("Unexpected ID format from the auth database.");

  // The manager's personal company becomes the eval company; the staff member joins it as a member.
  d1(
    `update organization set name = 'Stockroom Eval', slug = 'stockroom-eval-${tag}' where id = ${sqlText(row.orgId)}; ` +
      `insert into member (id, organizationId, userId, role, createdAt) values (${sqlText(randomBytes(16).toString("hex"))}, ${sqlText(row.orgId)}, ${sqlText(staffRow.userId)}, 'member', ${Date.now()})`,
  );

  const settings: EvalSettings = {
    EVAL_SERVER_URL: base,
    EVAL_ORG_ID: row.orgId,
    EVAL_MANAGER_EMAIL: manager.email,
    EVAL_MANAGER_PASSWORD: manager.password,
    EVAL_STAFF_EMAIL: staff.email,
    EVAL_STAFF_PASSWORD: staff.password,
  };
  writeEvalSettings(settings);
  console.log(`Saved the accounts to ${EVALS_ENV}. The eval company is ${row.orgId}.`);
  return settings;
}

/** What seed-my-company.ts doesn't copy: search descriptions, policies, settings and the playbook. $1 = eval company, $2 = source. */
const EXTRA_COPIES: { table: string; sql: string }[] = [
  {
    table: "products (descriptions for find_products)",
    sql: `update products mine
             set description = src.description, description_sha256 = src.description_sha256,
                 description_embedding = src.description_embedding, description_embedding_model = src.description_embedding_model
            from products src
           where mine.org_id = $1 and src.org_id = $2 and src.name = mine.name
             and src.description is not null and mine.description is null`,
  },
  {
    table: "policy_documents",
    sql: `insert into policy_documents (org_id, document_id, title, file, updated_at, updated_by)
          select $1, document_id, title, file, updated_at, 'evals:setup' from policy_documents where org_id = $2
          on conflict do nothing`,
  },
  {
    table: "policy_passages",
    sql: `insert into policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
          select $1, document_id, line, content, content_sha256, embedding, embedding_model from policy_passages where org_id = $2
          on conflict do nothing`,
  },
  {
    table: "company_settings",
    sql: `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_at, updated_by)
          select $1, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, now(), 'evals:setup' from company_settings where org_id = $2
          on conflict do nothing`,
  },
  {
    table: "company_playbook",
    sql: `insert into company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_at, updated_by)
          select $1, monthly_revenue_target, product_terms, sign_off_steps, now(), 'evals:setup' from company_playbook where org_id = $2
          on conflict do nothing`,
  },
];

async function copyData(evalOrg: string, sourceOrg: string): Promise<void> {
  console.log(`Copying sales data from ${sourceOrg} into the eval company...`);
  // Customers, products, orders and their lines: the existing seed script, pointed at the source company.
  // It inherits THIS run's environment (.env.staging or .env.production), so it writes to the same
  // branch as everything else here, never to the dev branch named in .env.
  execFileSync(process.execPath, ["scripts/seed-my-company.ts", evalOrg, "--from", sourceOrg], { stdio: "inherit", env: process.env });

  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    await client.query("begin");
    for (const step of EXTRA_COPIES) {
      const result = await client.query(step.sql, [evalOrg, sourceOrg]);
      console.log(`  ${step.table}: ${result.rowCount ?? 0} row(s)`);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await client.end();
  }
}

const fromIndex = process.argv.indexOf("--from");
const sourceOrg = fromIndex > 0 ? process.argv[fromIndex + 1] : process.env.POLICY_ORG_OSAID;
if (!sourceOrg || !ORG_ID.test(sourceOrg)) fail("Name the company to copy with --from <org-id>, or set POLICY_ORG_OSAID in .env.");
if (!process.env.MIGRATION_DATABASE_URL) fail("MIGRATION_DATABASE_URL is not set. Add the staging branch's owner (direct) connection string to .env.staging.");

const base = serverUrl();
const settings = existsSync(EVALS_ENV) ? readEvalSettings() : await createAccounts(base);
if (settings.EVAL_ORG_ID === sourceOrg) fail("The eval company can't be the company it copies from.");
await copyData(settings.EVAL_ORG_ID, sourceOrg);

// Both accounts connect like a client and land in the eval company with the right role.
for (const [who, email, password, role] of [
  ["manager", settings.EVAL_MANAGER_EMAIL, settings.EVAL_MANAGER_PASSWORD, "admin"],
  ["staff", settings.EVAL_STAFF_EMAIL, settings.EVAL_STAFF_PASSWORD, "member"],
] as const) {
  const token = await accessToken(base, { email, password }, settings.EVAL_ORG_ID);
  const me = await mcp<{ structuredContent?: { orgId?: string; role?: string } }>(base, token, "tools/call", { name: "whoami", arguments: {} });
  if (me.structuredContent?.orgId !== settings.EVAL_ORG_ID || me.structuredContent?.role !== role) {
    fail(`The ${who} account connected, but whoami says ${JSON.stringify(me.structuredContent)}.`);
  }
  console.log(`  ${who}: connects as ${role} of the eval company ✓`);
}
console.log("Ready. Run npm run evals.");
