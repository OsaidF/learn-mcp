import { env } from "cloudflare:workers";
import { sampleStatements, type SampleKey } from "../scripts/lib/samples";
import { asOwner } from "./db";
import { type Connection, connect, connectTo } from "./oauth";

// Test companies with the sample inventory (scripts/lib/samples.ts), and the
// people in them. Each test file makes its own throwaway companies and
// removes their rows afterwards.

/** A new company (the connection is its owner) with one sample's data. */
export async function sampleCompany(key: SampleKey): Promise<Connection> {
  const owner = await connect();
  await asOwner(sampleStatements(owner.orgId, key));
  return owner;
}

/** A new user, added to the company with this role, connected to it. */
export async function colleague(owner: Connection, role: "staff" | "manager"): Promise<Connection> {
  const person = await connect();
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), owner.orgId, person.userId, role, Date.now())
    .run();
  return connectTo(person, owner.orgId);
}

/** Children first, so the foreign keys allow it. */
const TABLES = [
  "import_row_errors",
  "import_batches",
  "imports",
  "stock_movements",
  "purchase_order_lines",
  "purchase_orders",
  "supplier_products",
  "products",
  "suppliers",
  "company_settings",
  "events",
  "event_subscriptions",
];

export async function removeCompanies(orgs: string[]): Promise<void> {
  await asOwner(TABLES.map((table) => ({ text: `delete from ${table} where org_id = any($1::text[])`, params: [orgs] })));
}
