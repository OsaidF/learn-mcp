// Shows how the database runs search_sales_policy's query, and what the
// passages cost to store (book lesson 19.14 and field guide F4, Blocks 11 to 13).
//
//   npm run explain:search                     as Osaid's company (policies/osaid)
//   npm run explain:search -- --company ali    as another company
//
// 1. The plan for the tool's own query (src/db/policy-search.ts), run as the
//    connector with the company set, exactly as the Worker runs it, with
//    EXPLAIN ANALYZE: did it use the vector index, or read the company's rows
//    through the primary key and measure each one exactly? Read a plan from the
//    most indented line up.
// 2. The same query as the owner, with no company and sequential scans turned
//    off: the plan that DOES use the HNSW index, to see what it looks like.
//    The owner bypasses row-level security, so this one sees every company's
//    passages; it is read-only and rolled back, and it is never how the
//    Worker searches.
// 3. What a passage costs to store: its text, its embedding, and the table
//    and index sizes.
import pg from "pg";
import { NEAREST_PASSAGES, POLICY_RESULTS } from "../src/db/policy-search.ts";
import { toSqlVector } from "../src/embeddings/embeddings.ts";
import { asCompany, chooseEmbedder, fail, option, orgIdFor } from "./lib/companies.ts";

const company = option("company") ?? "osaid";
const orgId = orgIdFor(company) ?? fail(`No POLICY_ORG_${company.toUpperCase()} set.`);
const embedder = chooseEmbedder();
const [question] = await embedder.embed(["How much off can I give a new client on their first order?"]);
const vector = toSqlVector(question!);
// The question's 1,024 numbers would fill the screen; show where they go instead.
const plan = (rows: Record<string, unknown>[]) =>
  rows.map((r) => `   ${String(r["QUERY PLAN"]).replace(/'\[[^\]]*\]'/g, "<the question's 1,024 numbers>")}`).join("\n");

// 1. The Worker's search, as the company.
const mine = await asCompany(orgId, "read", async (tx) => {
  const [count] = await tx.queryForCompany("select count(*)::int as n from policy_passages where org_id = $1 and embedding_model = $2", [embedder.model]);
  const rows = await tx.queryForCompany(`explain (analyze, costs off, timing off, summary off) ${NEAREST_PASSAGES}`, [vector, embedder.model, POLICY_RESULTS]);
  return { passages: Number(count?.n), plan: plan(rows) };
});
console.log(`1. search_sales_policy's query, as ${company} (${mine.passages} passages from ${embedder.model}):\n${mine.plan}\n`);

// 2 and 3 need the owner of the shared database.
const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? fail("MIGRATION_DATABASE_URL isn't set.");
const owner = new pg.Client({ connectionString: ownerUrl });
await owner.connect();
try {
  await owner.query("begin read only");
  await owner.query("select set_config('enable_seqscan', 'off', true)");
  const forced = await owner.query(
    `explain (costs off) select document_id, line from policy_passages order by embedding <=> $1::vector limit ${POLICY_RESULTS}`,
    [vector],
  );
  console.log(`2. The same search with no company to narrow by, and sequential scans off (owner, shared database):\n${plan(forced.rows)}\n`);

  const size = await owner.query(`
    select count(*)::int as passages,
           round(avg(pg_column_size(content)))::int as text_bytes,
           round(avg(pg_column_size(embedding)))::int as embedding_bytes,
           pg_total_relation_size('policy_passages') as table_and_indexes,
           coalesce(pg_relation_size(to_regclass('public.policy_passages_embedding')), 0) as hnsw_index
      from policy_passages`);
  const s = size.rows[0];
  console.log(
    "3. Storage (shared database, every company):\n" +
      `   ${s.passages} passages; per passage, ${s.text_bytes} bytes of text and ${s.embedding_bytes} bytes of embedding\n` +
      `   table with its indexes ${(Number(s.table_and_indexes) / 1024).toFixed(0)} KB, of which the HNSW index ${(Number(s.hnsw_index) / 1024).toFixed(0)} KB`,
  );
} finally {
  await owner.query("rollback").catch(() => undefined);
  await owner.end();
}
