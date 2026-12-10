import { TEST_EMBEDDING_MODEL, toSqlVector } from "../src/embeddings/embeddings";
import { testEmbed } from "../src/embeddings/test-embedder";
import { sha256Hex } from "../src/policy/split";
import { asOwner, type TenantDatabase } from "./db";

// Test data for search by meaning: policy passages and product descriptions,
// embedded with the offline stand-in (the same one the Worker uses under the
// tests), written by the owner for throwaway companies.

export type Rule = { document_id: string; title: string; line: number; content: string };

/** Stores a company's policy documents and their passages. `model` can be set to imitate passages from another model. */
export async function seedPolicies(orgId: string, rules: Rule[], database: TenantDatabase = "shared", model = TEST_EMBEDDING_MODEL): Promise<void> {
  const documents = [...new Map(rules.map((r) => [r.document_id, r.title])).entries()];
  const statements: { text: string; params: unknown[] }[] = documents.map(([documentId, title]) => ({
    text: "insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, $2, $3, $4, 'test')",
    params: [orgId, documentId, title, `policies/test/${documentId}.md`],
  }));
  for (const rule of rules) {
    statements.push({
      text: `insert into policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
             values ($1, $2, $3, $4, $5, $6::vector, $7)`,
      params: [orgId, rule.document_id, rule.line, rule.content, await sha256Hex(rule.content), toSqlVector(testEmbed(rule.content)), model],
    });
  }
  await asOwner(statements, database);
}

/** Adds products with embedded descriptions, in one category. */
export async function seedDescribedProducts(orgId: string, products: { name: string; description: string }[], database: TenantDatabase = "shared"): Promise<void> {
  const statements: { text: string; params: unknown[] }[] = [
    { text: "insert into categories (org_id, name) values ($1, 'Search test') on conflict do nothing", params: [orgId] },
  ];
  for (const product of products) {
    statements.push({
      text: `insert into products (org_id, category_id, name, catalog_price, description, description_sha256, description_embedding, description_embedding_model)
             select $1, category_id, $2, 12.50, $3, $4, $5::vector, $6 from categories where org_id = $1 and name = 'Search test'`,
      params: [orgId, product.name, product.description, await sha256Hex(product.description), toSqlVector(testEmbed(product.description)), TEST_EMBEDDING_MODEL],
    });
  }
  await asOwner(statements, database);
}

/** Removes everything the helpers above wrote for these companies. Passages go with their documents. */
export async function removeSearchData(orgIds: string[], database: TenantDatabase = "shared"): Promise<void> {
  await asOwner(
    ["public.policy_documents", "public.products", "public.categories"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgIds],
    })),
    database,
  );
}
