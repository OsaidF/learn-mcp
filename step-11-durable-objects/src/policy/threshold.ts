import { TEST_EMBEDDING_MODEL, WORKERS_AI_MODEL } from "../embeddings/embeddings.ts";

/**
 * The lowest similarity (1 - cosine distance) a search accepts, per model
 * (book lesson 19.15). There is always a nearest passage, even for a question
 * the policies don't cover; below this, the search abstains instead of
 * offering the closest wrong rule.
 *
 * Each model needs its own threshold, because each spreads its scores
 * differently. Both are set from the question set: npm run eval:retrieval --
 * --sweep shows the two numbers at every threshold, and the value is taken
 * from the middle of the range that keeps every answer AND abstains on every
 * off-topic question, not from its edge. Record the value and why in NOTES.md.
 *
 * - test-lexicon-v1: 0.25. The book suggests 0.3; on this question set the
 *   off-topic questions' nearest passage scores at most 0.18 and the weakest
 *   expected rule 0.29, so 0.25 sits in the middle of that gap.
 * - bge-m3: 0.46, tuned on 2026-12-07. The off-topic questions' nearest
 *   passage scores at most 0.39 (the cricket question), and the weakest
 *   expected rule 0.53 (Ali's grinder question, returns line 8); the sweep is
 *   perfect from 0.40 to 0.525, and 0.46 sits in the middle. The gap is only
 *   0.14 wide, so run the question set again after any change to the
 *   policies, the questions or the model.
 */
export const SIMILARITY_THRESHOLDS: Readonly<Record<string, number>> = {
  [WORKERS_AI_MODEL]: 0.46,
  [TEST_EMBEDDING_MODEL]: 0.25,
};

export function thresholdFor(model: string): number {
  const threshold = SIMILARITY_THRESHOLDS[model];
  if (threshold === undefined) throw new Error(`No similarity threshold is set for ${model}. Add one to src/policy/threshold.ts.`);
  return threshold;
}
