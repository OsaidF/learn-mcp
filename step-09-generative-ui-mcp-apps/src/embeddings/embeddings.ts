import { z } from "zod";
import { TEST_EMBEDDING_MODEL, testEmbed } from "./test-embedder.ts";

/**
 * Embeddings: text in, 1,024 numbers out per text (book lesson 19.13, field
 * guide F4).
 *
 * This file is shared by the Worker (through the AI binding, src/embeddings/worker.ts)
 * and the Node scripts (through Workers AI's REST API), so it imports nothing
 * Worker-only. Both paths go through the same check, so a vector of the wrong
 * length is stopped here, loudly, before it can reach the database or a search.
 *
 * Why one model for everything: an embeddings model places meanings in its
 * own space. Numbers from two models are not comparable, so the question must
 * be embedded by the same model as the passages it is compared with. Every
 * stored embedding records `model`, and a search only reads rows whose model
 * matches the one that embedded the question.
 */

/** bge-m3's size. The vector(1024) columns (migration 0008) must match it. */
export const EMBEDDING_DIMENSIONS = 1024;

/** The real model: bge-m3 from BAAI, run on Cloudflare Workers AI. */
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";

export { TEST_EMBEDDING_MODEL };

/** Which embedder to use, from the EMBEDDINGS setting. */
export const EmbeddingsSetting = z.enum(["workers-ai", "test"]);
export type EmbeddingsSetting = z.infer<typeof EmbeddingsSetting>;

export type Embedder = {
  /** Stored beside every embedding, and matched by every search. */
  readonly model: string;
  /** One vector per text, in the same order. Every vector has EMBEDDING_DIMENSIONS numbers, or this throws. */
  embed(texts: string[]): Promise<number[][]>;
};

/** Anything wrong with what the model sent back. Never caught quietly. */
export class EmbeddingError extends Error {}

/**
 * Fails loudly unless there is exactly one vector per text and every vector
 * has 1,024 finite numbers. Cloudflare's pages give bge-m3's price but not its
 * dimensions, so the code checks every time (field guide F4).
 */
export function checkVectors(model: string, texts: number, vectors: number[][]): number[][] {
  if (vectors.length !== texts) {
    throw new EmbeddingError(`${model} returned ${vectors.length} embeddings for ${texts} texts.`);
  }
  vectors.forEach((vector, i) => {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(`${model} returned ${vector.length} numbers for text ${i + 1}; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every(Number.isFinite)) throw new EmbeddingError(`${model} returned a number that isn't finite for text ${i + 1}.`);
  });
  return vectors;
}

/** pgvector reads a vector from text like [0.1,-0.2,...]; send it as a parameter and cast with $n::vector. */
export function toSqlVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// bge-m3's answer to { text: [...] }. The binding's type is a union of several
// answer shapes, so the one we need is checked at run time, not assumed.
const BgeM3Embeddings = z.object({ data: z.array(z.array(z.number())) });

// Texts per call. Small enough for one request; policies are a few dozen rules.
const BATCH_SIZE = 50;
// The longest text we send. A rule is under 500 characters; a question under 500.
const MAX_TEXT_CHARS = 2000;

/** bge-m3 through any transport: `run` sends one batch and returns the model's raw answer. */
export function bgeM3Embedder(run: (texts: string[]) => Promise<unknown>): Embedder {
  return {
    model: WORKERS_AI_MODEL,
    async embed(texts) {
      const tooLong = texts.findIndex((text) => text.length > MAX_TEXT_CHARS || text.trim() === "");
      if (tooLong >= 0) throw new EmbeddingError(`Text ${tooLong + 1} is empty or longer than ${MAX_TEXT_CHARS} characters.`);
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += BATCH_SIZE) {
        const batch = texts.slice(start, start + BATCH_SIZE);
        const answer = BgeM3Embeddings.safeParse(await run(batch));
        if (!answer.success) throw new EmbeddingError(`${WORKERS_AI_MODEL} sent back something other than embeddings.`);
        vectors.push(...checkVectors(WORKERS_AI_MODEL, batch.length, answer.data.data));
      }
      return vectors;
    },
  };
}

/** Inside the Worker: the AI binding ("ai": { "binding": "AI" } in wrangler.jsonc). */
export function bindingEmbedder(ai: Ai): Embedder {
  return bgeM3Embedder((texts) => ai.run(WORKERS_AI_MODEL, { text: texts }));
}

/**
 * From your computer (npm run embed, npm run eval:retrieval): Workers AI's
 * REST API, with an API token that has Workers AI Read and Edit.
 */
export function restEmbedder(accountId: string, apiToken: string): Embedder {
  return bgeM3Embedder(async (texts) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${WORKERS_AI_MODEL}`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: texts }),
    });
    if (!response.ok) {
      // The body can echo the request; report only the status.
      throw new EmbeddingError(`Workers AI answered ${response.status} ${response.statusText}. Check CLOUDFLARE_ACCOUNT_ID and the API token's Workers AI permissions.`);
    }
    return ((await response.json()) as { result?: unknown }).result;
  });
}

/**
 * The stand-in for tests and CI: deterministic and offline. It shows the
 * wiring is right (company, citations, threshold), never how good a real
 * model is. Its vectors go through the same check as the real ones.
 */
export const testEmbedder: Embedder = {
  model: TEST_EMBEDDING_MODEL,
  async embed(texts) {
    return checkVectors(TEST_EMBEDDING_MODEL, texts.length, texts.map(testEmbed));
  },
};
