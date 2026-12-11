import { env } from "cloudflare:workers";
import { bindingEmbedder, type Embedder, EmbeddingsSetting, testEmbedder } from "./embeddings";

/**
 * The embedder the Worker uses, chosen by the EMBEDDINGS setting:
 * - "workers-ai" (wrangler.jsonc vars, so deployed and under wrangler dev):
 *   bge-m3 through the AI binding.
 * - "test" (vitest.config.ts and CI): the offline stand-in, so tests need no
 *   network or Cloudflare account.
 * Any other value stops the call, rather than quietly picking one: a search
 * whose question is embedded by a different model than its passages would
 * compare numbers that mean different things.
 */
export function workerEmbedder(): Embedder {
  // wrangler types gives EMBEDDINGS the literal type of its value in
  // wrangler.jsonc; the tests set another value, so check it as a string.
  const setting = EmbeddingsSetting.safeParse(env.EMBEDDINGS as string);
  if (!setting.success) throw new Error('EMBEDDINGS must be "workers-ai" or "test".');
  return setting.data === "test" ? testEmbedder : bindingEmbedder(env.AI);
}
