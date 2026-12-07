// Runs the retrieval question set (evals/retrieval.json) and reports two
// numbers (book lesson 19.16):
//
//   found in the top three    of the questions the policies answer, how many
//                             got the expected rule among the passages returned
//   abstained when it should  of the questions they don't answer, how many got
//                             no passages at all
//
//   npm run eval:retrieval                       the current model and threshold
//   npm run eval:retrieval -- --sweep            the two numbers at other thresholds, to tune
//   npm run eval:retrieval -- --threshold 0.55   one other threshold
//   npm run eval:retrieval -- --database shared  skip the tier lookup (CI)
//
// Each question is asked AS ITS COMPANY: embedded with the current embedder
// (EMBEDDINGS), then searched with the Worker's own query and threshold rule
// (src/db/policy-search.ts) as the connector, with the company set, under
// row-level security. So what this measures is what search_sales_policy does.
//
// The run fails (exit code 1) if either number is below the pass mark that
// evals/retrieval.json sets for the model. A model with no pass mark yet is
// reported, not judged: record its numbers there once you have tuned it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { applyThreshold, nearestPolicyPassages, type PolicyPassage } from "../src/db/policy-search.ts";
import { thresholdFor } from "../src/policy/threshold.ts";
import { asCompany, chooseEmbedder, fail, option, orgIdFor } from "./lib/companies.ts";

const Expected = z.union([z.literal("abstain"), z.object({ document_id: z.string(), line: z.number().int() })]);
const PassMark = z.object({ found_in_top_three: z.number().int(), abstained_when_it_should: z.number().int() });
const QuestionSet = z.object({
  pass_marks: z.record(z.string(), PassMark.nullable()),
  questions: z.array(z.object({ company: z.string(), question: z.string().min(3), expect: Expected })).min(1),
});

const set = QuestionSet.parse(JSON.parse(await readFile(join(import.meta.dirname, "..", "evals", "retrieval.json"), "utf8")));
const embedder = chooseEmbedder();

// 1. Embed every question at once, then fetch each one's nearest passages,
//    before any threshold, as its own company.
const vectors = await embedder.embed(set.questions.map((q) => q.question));
const candidates: PolicyPassage[][] = [];
for (const [i, q] of set.questions.entries()) {
  const orgId = orgIdFor(q.company) ?? fail(`No POLICY_ORG_${q.company.toUpperCase()} set for "${q.question}".`);
  candidates.push(await asCompany(orgId, "read", (tx) => nearestPolicyPassages(tx, vectors[i]!, embedder.model)));
}

type Score = { found: number; answerable: number; abstained: number; offTopic: number };

/** The two numbers at one threshold, with the tool's own rule for what comes back. */
function score(threshold: number, show = false): Score {
  const s: Score = { found: 0, answerable: 0, abstained: 0, offTopic: 0 };
  set.questions.forEach((q, i) => {
    const result = applyThreshold(candidates[i]!, threshold);
    const returned = result.kind === "found" ? result.passages : [];
    let ok: boolean;
    if (q.expect === "abstain") {
      s.offTopic++;
      ok = result.kind === "abstained";
      if (ok) s.abstained++;
    } else {
      const want = q.expect;
      s.answerable++;
      ok = returned.some((p) => p.document_id === want.document_id && p.line === want.line);
      if (ok) s.found++;
    }
    if (show) {
      const expected = q.expect === "abstain" ? "abstain" : `${q.expect.document_id}:${q.expect.line}`;
      const got = result.kind === "abstained" ? `abstained (nearest ${(result.nearest ?? 0).toFixed(2)})` : returned.map((p) => `${p.document_id}:${p.line} ${p.similarity.toFixed(2)}`).join(", ");
      console.log(`${ok ? "pass" : "FAIL"}  ${q.company.padEnd(6)} ${expected.padEnd(16)} ${q.question}\n      got: ${got}`);
    }
  });
  return s;
}

const summary = (s: Score) => `found in the top three ${s.found}/${s.answerable}, abstained when it should ${s.abstained}/${s.offTopic}`;

// 2. Tuning: the two numbers at other thresholds. A good threshold keeps every
//    answer and abstains on every off-topic question; pick from the middle of
//    the range that does, not its edge.
if (process.argv.includes("--sweep")) {
  console.log(`Model ${embedder.model}, threshold now ${thresholdFor(embedder.model)}\n`);
  for (let t = 0.2; t <= 0.9001; t += 0.025) console.log(`threshold ${t.toFixed(3)}: ${summary(score(t))}`);
  process.exit(0);
}

// 3. The run itself.
const forced = option("threshold");
const threshold = forced ? Number(forced) : thresholdFor(embedder.model);
if (!(threshold > 0 && threshold < 1)) fail("--threshold must be between 0 and 1.");
console.log(`Model ${embedder.model}, threshold ${threshold}${forced ? " (from --threshold)" : ""}\n`);
const result = score(threshold, true);
console.log(`\n${summary(result)}`);

const mark = set.pass_marks[embedder.model];
if (forced) {
  console.log("Not judged: --threshold is for trying values. Set the threshold in src/policy/threshold.ts, then run without it.");
} else if (!mark) {
  console.log(`No pass mark for ${embedder.model} yet. Once you have tuned the threshold, record these numbers in evals/retrieval.json.`);
} else if (result.found < mark.found_in_top_three || result.abstained < mark.abstained_when_it_should) {
  fail(`FAILED: below the pass mark (found in the top three ${mark.found_in_top_three}, abstained when it should ${mark.abstained_when_it_should}).`);
} else {
  console.log("Passed: at or above the pass mark.");
}
