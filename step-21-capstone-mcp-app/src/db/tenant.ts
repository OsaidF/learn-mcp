import { Client } from "pg";
import type { TenantContext } from "../tenant/context";
import { databaseFor } from "../tenant/router";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { sqlSummary, tenantAttributes, withSpan } from "../observability/spans";

/**
 * The one way the Worker reaches the business database: forTenant.
 *
 * The tenant router (src/tenant/router.ts) picks the database: the shared one
 * for a shared-tier company, the company's own for an enterprise one. The
 * caller never learns which. Then every tool call opens one connection through Hyperdrive, as the connector
 * role (stockroom_app), and runs all its queries in one transaction that
 * belongs to one company:
 *
 *   BEGIN [READ ONLY]
 *   set_config('app.tenant_id', <company from the verified token>, true)
 *   ...the tool's queries...
 *   COMMIT  (or ROLLBACK on any error)
 *
 * The `true` makes the setting local to this transaction (book lesson 19.9).
 * Hyperdrive and Neon's pooler hand the same database connection to other
 * requests afterwards; a setting that outlived the transaction could make the
 * next company's query run as this one. A transaction-local setting is gone
 * at COMMIT or ROLLBACK, whatever happens.
 *
 * Opening a client per call is cheap: Hyperdrive keeps the real, warm
 * connections to Neon next to the database. Nothing stays in Worker memory.
 */

/** A row as pg returns it. bigint and numeric come back as strings unless the SQL casts them (::int, ::float8). */
export type Row = Record<string, unknown>;

export class DatabaseNotConfigured extends Error {}

/** What a tool's callback can do inside its company's transaction. */
export type Tx = {
  /**
   * Runs one of the server's fixed queries with the caller's company as $1.
   * Every query still filters on org_id = $1 itself; row-level security is the
   * second guard behind that filter, not a replacement for it. The SQL text is
   * always a constant written in this project: no tool accepts SQL.
   */
  queryForCompany(text: string, params?: unknown[]): Promise<Row[]>;
  /** A fixed query that doesn't take the company (for example, reading Postgres's catalog). Row-level security still applies. */
  query(text: string, params?: unknown[]): Promise<Row[]>;
};

export type Mode = "read" | "write";

/**
 * Traced (step 17): the whole transaction is one "db.transaction" span, with
 * a "db.query" span per query inside it, so a slow tool call shows whether
 * the time went to connecting, to one slow query or to many small ones.
 */
export async function forTenant<T>(tenant: TenantContext, mode: Mode, run: (tx: Tx) => Promise<T>): Promise<T> {
  const attributes = { ...tenantAttributes(tenant), "db.system": "postgresql", "db.mode": mode, "stockroom.database": tenant.dbBinding ?? "shared" };
  return withSpan("db.transaction", attributes, async (span) => {
    let queries = 0;
    const traced = async (client: Client, text: string, params: unknown[]): Promise<Row[]> => {
      queries++;
      return withSpan("db.query", { "db.system": "postgresql", "db.query.text": sqlSummary(text) }, async (querySpan) => {
        const result = await client.query(text, params);
        querySpan.setAttributes({ "db.response.returned_rows": result.rowCount ?? result.rows.length });
        return result.rows as Row[];
      });
    };
    try {
      return await transaction(tenant, mode, run, traced);
    } finally {
      span.setAttributes({ "db.query_count": queries });
    }
  });
}

async function transaction<T>(
  tenant: TenantContext,
  mode: Mode,
  run: (tx: Tx) => Promise<T>,
  traced: (client: Client, text: string, params: unknown[]) => Promise<Row[]>,
): Promise<T> {
  const db = databaseFor(tenant);
  if (!db) {
    throw new DatabaseNotConfigured(
      "This company's Hyperdrive binding is missing: add it to wrangler.jsonc, and locally set " +
        "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> in .env.",
    );
  }
  const client = new Client({ connectionString: db.connectionString });
  // A connection can fail outside any query: the server closes it, or (with
  // pg's Workers socket) the socket reports "closed" just after client.end().
  // pg reports that as an 'error' event; with no listener it would crash the
  // request as an unhandled error. A query that is running when this happens
  // still fails on its own, so here it is only logged.
  client.on("error", (error) => log.warn("database connection closed", { orgId: tenant.orgId, requestId: tenant.requestId, ...describeForLog(error) }));
  await withSpan("db.connect", { "db.system": "postgresql" }, () => client.connect());
  try {
    // A read tool's transaction can't write, even by mistake.
    await client.query(mode === "read" ? "begin read only" : "begin");
    try {
      // The company comes only from the verified token (tenant.orgId), sent as
      // a parameter, never pasted into the SQL. The timeout stops one slow
      // query from holding a pooled connection for long.
      await client.query("select set_config('app.tenant_id', $1, true), set_config('statement_timeout', '10s', true)", [
        tenant.orgId,
      ]);
      const tx: Tx = {
        queryForCompany: (text, params = []) => traced(client, text, [tenant.orgId, ...params]),
        query: (text, params = []) => traced(client, text, params),
      };
      const result = await run(tx);
      await client.query("commit");
      return result;
    } catch (error) {
      // Undo everything this call wrote. If the connection itself broke there
      // is nothing to roll back, so a failure here is ignored and the original
      // error is the one reported.
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}
