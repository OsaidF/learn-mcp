import { env } from "cloudflare:workers";
import { Client } from "pg";

// Test-only database access, outside the tools:
// - as the OWNER role, to create and delete the tests' throwaway companies and
//   to check what is really stored. The owner bypasses row-level security,
//   which is exactly why the Worker never uses it.
// - as the CONNECTOR role (stockroom_app), the Worker's own role, through the
//   same HYPERDRIVE binding the tools use, to test what that role can and
//   can't do when a query goes wrong.

const testEnv = env as unknown as { TEST_OWNER_DATABASE_URL: string; TEST_HARBOR_OWNER_DATABASE_URL: string };
const ownerUrl = testEnv.TEST_OWNER_DATABASE_URL;

/** True when .env gives the tests both database roles; Postgres tests are skipped otherwise. */
export const hasDatabase = Boolean(ownerUrl);

/** True when .env also gives the enterprise company's own database (Harbor's); the cross-tier tests are skipped otherwise. */
export const hasDedicated = hasDatabase && Boolean(testEnv.TEST_HARBOR_OWNER_DATABASE_URL);

/**
 * The owner URLs of every tenant database the tests may use: the shared one
 * and Harbor's dedicated one, so tests can seed a company where the router
 * will look for it, and check where rows really landed.
 */
export const ownerDatabases = { shared: ownerUrl, harbor: testEnv.TEST_HARBOR_OWNER_DATABASE_URL };
export type TenantDatabase = keyof typeof ownerDatabases;

async function open(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  // pg's Workers socket can report "closed" just after end(); see src/db/tenant.ts.
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

/** Runs the statements in one transaction as the owner (of the shared database unless named): all of them, or none. */
export async function asOwner(statements: { text: string; params?: unknown[] }[], database: TenantDatabase = "shared"): Promise<void> {
  const client = await open(ownerDatabases[database]);
  try {
    await client.query("begin");
    for (const { text, params } of statements) await client.query(text, params);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

/** One query as the owner (of the shared database unless named), outside row-level security, to check what is really stored. */
export async function ownerRows(text: string, params: unknown[] = [], database: TenantDatabase = "shared"): Promise<Record<string, unknown>[]> {
  const client = await open(ownerDatabases[database]);
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

/**
 * Runs `run` as the owner inside a transaction that is always rolled back,
 * so a test can try something destructive (TRUNCATE) and leave nothing behind.
 */
export async function asOwnerRolledBack<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = await open(ownerUrl);
  try {
    await client.query("begin");
    return await run(client);
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

/**
 * Runs `run` as the connector role, with `company` set the way forTenant sets
 * it (or with no company at all when null), inside a transaction that is
 * always rolled back: whatever a test writes, nothing is kept.
 * Postgres errors are left to the test, so it can check their codes.
 * Through the same HYPERDRIVE binding the Worker uses for the shared tier.
 */
export async function asConnector<T>(company: string | null, run: (client: Client) => Promise<T>): Promise<T> {
  const client = await open(env.HYPERDRIVE.connectionString);
  try {
    await client.query("begin");
    if (company !== null) await client.query("select set_config('app.tenant_id', $1, true)", [company]);
    return await run(client);
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

/** The Postgres error code a promise rejects with, or "none" if it succeeds. */
export async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "none";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? "no code");
  }
}

/**
 * Runs `run` with a SAVEPOINT around it and rolls back to it afterwards, so a
 * statement that fails (as a test expects) doesn't abort the surrounding
 * transaction and the next check can still run.
 */
export async function attempt<T>(client: Client, run: () => Promise<T>): Promise<string> {
  await client.query("savepoint attempt");
  const code = await errorCode(run());
  await client.query("rollback to savepoint attempt");
  return code;
}
