// What npm run embed, npm run eval:retrieval and the product search trial
// share: which company a policies/<folder> is, which database it lives in,
// how to reach it as the connector with the company set, and which embedder
// to use. Kept in one place so the scripts can't drift apart.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";
import type { Tx } from "../../src/db/tenant.ts";
import { type Embedder, EmbeddingsSetting, restEmbedder, testEmbedder } from "../../src/embeddings/embeddings.ts";
import { AUTH_DB, WRANGLER_ENV_ARGS } from "./target.ts";

const ROOT = join(import.meta.dirname, "..", "..");

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

export function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

/** EMBEDDINGS=workers-ai (bge-m3 through the REST API, the default) or test (the offline stand-in). */
export function chooseEmbedder(): Embedder {
  const setting = EmbeddingsSetting.safeParse(process.env.EMBEDDINGS ?? "workers-ai");
  if (!setting.success) fail('EMBEDDINGS must be "workers-ai" or "test".');
  if (setting.data === "test") return testEmbedder;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!accountId || !token) {
    fail(
      "bge-m3 needs CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env (an API token with Workers AI Read and Edit). " +
        "To run with the offline test embedder instead, set EMBEDDINGS=test.",
    );
  }
  return restEmbedder(accountId, token);
}

/** The org ID for a policies/<folder>, from POLICY_ORG_<FOLDER>, or undefined if it isn't set. */
export function orgIdFor(folder: string): string | undefined {
  const name = `POLICY_ORG_${folder.toUpperCase().replace(/-/g, "_")}`;
  const orgId = process.env[name];
  if (orgId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) fail(`${name} doesn't look like an org ID.`);
  return orgId;
}

/**
 * The company's Hyperdrive binding: HYPERDRIVE for the shared tier, its own
 * TENANT_DB_* for the enterprise tier, from the tenants catalog in the remote
 * D1, as the Worker's tenant router does. --database shared|TENANT_DB_<NAME>
 * skips the lookup (CI has no D1).
 */
const bindings = new Map<string, string>();

export function bindingFor(orgId: string): string {
  const forced = option("database");
  if (forced) return forced === "shared" ? "HYPERDRIVE" : forced;
  const known = bindings.get(orgId);
  if (known) return known;
  const binding = lookUpBinding(orgId);
  bindings.set(orgId, binding);
  return binding;
}

function lookUpBinding(orgId: string): string {
  // orgId has passed orgIdFor's strict pattern, so it is safe in this SQL.
  const wranglerBin = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  const output = execFileSync(
    process.execPath,
    [wranglerBin, "d1", "execute", AUTH_DB, ...WRANGLER_ENV_ARGS, "--remote", "--json", "--command", `select tier, db_binding from tenants where org_id = '${orgId}'`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const row = (JSON.parse(output) as { results?: { tier: string; db_binding: string | null }[] }[])[0]?.results?.[0];
  if (!row) fail(`Company ${orgId} isn't in the tenants catalog (${AUTH_DB}). Has anyone from it signed in?`);
  if (row.tier === "shared") return "HYPERDRIVE";
  if (!row.db_binding) fail(`Company ${orgId} is enterprise but names no database binding.`);
  return row.db_binding;
}

/** The connector's (stockroom_app's) connection string for a binding, from .env. */
export function connectorUrl(binding: string): string {
  if (!/^(HYPERDRIVE|TENANT_DB_[A-Z0-9_]+)$/.test(binding)) fail(`"${binding}" isn't a database binding (HYPERDRIVE or TENANT_DB_<NAME>).`);
  const name = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
  return process.env[name] || fail(`${name} isn't set. Add the connector's connection string for ${binding} to .env.`);
}

/**
 * Runs `run` in one transaction as the connector, with the company set for
 * that transaction only: the same shape as the Worker's forTenant, so the
 * scripts run the Worker's own queries under the same row-level security.
 * Commits on success, rolls back on any error.
 */
export async function asCompany<T>(orgId: string, mode: "read" | "write", run: (tx: Tx) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: connectorUrl(bindingFor(orgId)) });
  await client.connect();
  try {
    await client.query(mode === "read" ? "begin read only" : "begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const tx: Tx = {
      queryForCompany: async (text, params = []) => (await client.query(text, [orgId, ...params])).rows,
      query: async (text, params = []) => (await client.query(text, params)).rows,
    };
    const result = await run(tx);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}
