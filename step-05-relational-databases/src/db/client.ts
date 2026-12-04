import { type NeonQueryFunction, neon } from "@neondatabase/serverless";
import type { Caller } from "../auth/caller";

/**
 * Neon's HTTP driver: each query is one HTTPS request, so nothing (no socket,
 * no pool) is held between requests and nothing lives in Worker memory.
 * Creating the function is cheap; it opens no connection by itself.
 */
export type Sql = NeonQueryFunction<false, false>;

export class DatabaseNotConfigured extends Error {}

export function getSql(databaseUrl: string | undefined): Sql {
  if (!databaseUrl) {
    throw new DatabaseNotConfigured(
      "DATABASE_URL is not set: add it to .dev.vars locally, or run `npx wrangler secret put DATABASE_URL` for the deployed Worker.",
    );
  }
  return neon(databaseUrl);
}

/** A row as the driver returns it. Numbers come back as numbers only when the SQL casts them (::int, ::float8). */
export type Row = Record<string, unknown>;

/**
 * Runs one of the server's fixed queries for the caller's company.
 *
 * The company is always $1 and always comes from the verified caller, never
 * from a tool argument, so every query is scoped the same way. Any other
 * parameters follow as $2, $3 and so on. The SQL text is always a constant
 * written in this project: no tool accepts SQL from the model.
 */
export async function queryForCompany(sql: Sql, caller: Caller, text: string, params: unknown[] = []): Promise<Row[]> {
  return (await sql.query(text, [caller.orgId, ...params])) as Row[];
}
