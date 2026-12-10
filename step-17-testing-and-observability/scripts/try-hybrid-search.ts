// A trial, not a feature: does search by WORDS beside search by MEANING find
// products named by a code or size ("12oz", "600ml", "5000") better than
// meaning alone? (book lesson 19.14, field guide F4 Block 14)
//
//   npm run try:hybrid
//
// For each question in evals/product-codes.json, as its company (connector
// role, company set, row-level security), it lists the top three products:
// - by meaning: nearest description embeddings (what find_products does)
// - by words:   Postgres full-text search on the name and description
// - hybrid:     both lists merged by reciprocal rank fusion: each product
//               scores 1 / (60 + its place) in each list it is in, summed
// and reports, for each way, how many questions found the expected product in
// the top three. Hybrid search earns a place in find_products only if it
// finds more than meaning alone. Read only: it changes nothing.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { toSqlVector } from "../src/embeddings/embeddings.ts";
import { asCompany, chooseEmbedder, fail, orgIdFor } from "./lib/companies.ts";

const Trial = z.object({
  company: z.string(),
  questions: z.array(z.object({ question: z.string(), expect: z.string() })).min(1),
});
const trial = Trial.parse(JSON.parse(await readFile(join(import.meta.dirname, "..", "evals", "product-codes.json"), "utf8")));
const orgId = orgIdFor(trial.company) ?? fail(`No POLICY_ORG_${trial.company.toUpperCase()} set.`);
const embedder = chooseEmbedder();
const vectors = await embedder.embed(trial.questions.map((q) => q.question));

const BY_MEANING = `
  select name from products
   where org_id = $1 and description_embedding_model = $3
   order by description_embedding <=> $2::vector
   limit 5`;

// 'simple' keeps codes such as 12oz and 600ml whole (no stemming, no stop
// words dropped); words are joined with | (or), most matching words first.
const BY_WORDS = `
  select name from products
   where org_id = $1 and to_tsvector('simple', name || ' ' || coalesce(description, '')) @@ to_tsquery('simple', $2)
   order by ts_rank(to_tsvector('simple', name || ' ' || coalesce(description, '')), to_tsquery('simple', $2)) desc, name
   limit 5`;

const STOP = new Set("a an the of do we have what does is are for to it cost price".split(" "));
const wordsQuery = (q: string) =>
  [...new Set(q.toLowerCase().match(/[a-z0-9]+/g) ?? [])].filter((w) => !STOP.has(w)).join(" | ") || "nothing";

function fuse(...lists: string[][]): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) list.forEach((name, i) => scores.set(name, (scores.get(name) ?? 0) + 1 / (60 + i + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

const hits = { meaning: 0, words: 0, hybrid: 0 };
console.log(`Model ${embedder.model}, company ${trial.company}\n`);
for (const [i, q] of trial.questions.entries()) {
  const { meaning, words } = await asCompany(orgId, "read", async (tx) => ({
    meaning: (await tx.queryForCompany(BY_MEANING, [toSqlVector(vectors[i]!), embedder.model])).map((r) => String(r.name)),
    words: (await tx.queryForCompany(BY_WORDS, [wordsQuery(q.question)])).map((r) => String(r.name)),
  }));
  const ways = { meaning, words, hybrid: fuse(meaning, words) };
  console.log(`${q.question}  (expect: ${q.expect})`);
  for (const [way, list] of Object.entries(ways) as [keyof typeof hits, string[]][]) {
    const top = list.slice(0, 3);
    const place = top.indexOf(q.expect);
    if (place >= 0) hits[way]++;
    console.log(`  ${way.padEnd(8)} ${place >= 0 ? `#${place + 1}` : "miss"}  ${top.join(" | ") || "(nothing)"}`);
  }
}
const n = trial.questions.length;
console.log(`\nIn the top three: by meaning ${hits.meaning}/${n}, by words ${hits.words}/${n}, hybrid ${hits.hybrid}/${n}`);
console.log(
  hits.hybrid > hits.meaning
    ? "Hybrid finds more than meaning alone on these questions: worth adding to find_products (then run the policy question set again)."
    : "Hybrid finds no more than meaning alone on these questions: keep find_products as it is.",
);
