import { describe, expect, it } from "vitest";
import {
  bgeM3Embedder,
  checkVectors,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  TEST_EMBEDDING_MODEL,
  testEmbedder,
  toSqlVector,
  WORKERS_AI_MODEL,
} from "../../src/embeddings/embeddings";
import { testTokens } from "../../src/embeddings/test-embedder";
import { workerEmbedder } from "../../src/embeddings/worker";
import { thresholdFor } from "../../src/policy/threshold";

// No network here: the real model is never called. bge-m3's answers are
// imitated, to check that whatever it sends back is checked.

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0); // both have length 1
const ones = (n: number) => new Array<number>(n).fill(0.01);

describe("the 1,024-number check", () => {
  it("accepts one vector of 1,024 numbers per text", () => {
    expect(checkVectors("m", 2, [ones(1024), ones(1024)])).toHaveLength(2);
  });

  it("fails loudly on a vector of any other length", () => {
    expect(() => checkVectors("m", 1, [ones(768)])).toThrow(/768 numbers for text 1; expected 1024/);
    expect(() => checkVectors("m", 1, [ones(1536)])).toThrow(EmbeddingError);
  });

  it("fails on a missing or extra vector, or a number that isn't finite", () => {
    expect(() => checkVectors("m", 2, [ones(1024)])).toThrow(/1 embeddings for 2 texts/);
    expect(() => checkVectors("m", 1, [[...ones(1023), Number.NaN]])).toThrow(/finite/);
  });
});

describe("bge-m3 (imitated)", () => {
  it("sends the texts in batches and checks every answer", async () => {
    const batches: number[] = [];
    const embedder = bgeM3Embedder(async (texts) => {
      batches.push(texts.length);
      return { shape: [texts.length, 1024], data: texts.map(() => ones(1024)) };
    });
    const vectors = await embedder.embed(Array.from({ length: 120 }, (_, i) => `rule ${i}`));
    expect(vectors).toHaveLength(120);
    expect(batches).toEqual([50, 50, 20]);
    expect(embedder.model).toBe(WORKERS_AI_MODEL);
  });

  it("refuses an answer with the wrong number of dimensions", async () => {
    const embedder = bgeM3Embedder(async (texts) => ({ data: texts.map(() => ones(384)) }));
    await expect(embedder.embed(["a rule"])).rejects.toThrow(/384 numbers/);
  });

  it("refuses an answer that isn't embeddings at all", async () => {
    const embedder = bgeM3Embedder(async () => ({ request_id: "queued" }));
    await expect(embedder.embed(["a rule"])).rejects.toThrow(/something other than embeddings/);
  });

  it("refuses empty or overlong text before calling the model", async () => {
    let called = false;
    const embedder = bgeM3Embedder(async () => {
      called = true;
      return {};
    });
    await expect(embedder.embed(["  "])).rejects.toThrow(/empty or longer/);
    await expect(embedder.embed(["x".repeat(2001)])).rejects.toThrow(/empty or longer/);
    expect(called).toBe(false);
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("is what the Worker uses under the tests (EMBEDDINGS=test)", () => {
    expect(workerEmbedder().model).toBe(TEST_EMBEDDING_MODEL);
  });

  it("gives the same 1,024 numbers, of length 1, every time", async () => {
    const [a, b] = await testEmbedder.embed(["Can a new customer get 15% off?", "Can a new customer get 15% off?"]);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
    expect(cosine(a!, a!)).toBeCloseTo(1, 10);
  });

  it("puts phrases with the same meaning together, from its fixed word list", async () => {
    expect(testTokens("purchase order")).toEqual(testTokens("PO"));
    expect(testTokens("send it back")).toEqual(testTokens("return"));
    const [question, rule, unrelated] = await testEmbedder.embed([
      "how much off can I give a new client?",
      "A new customer's first order may get at most 15% off the catalog price.",
      "Chilled items such as milk must be reported within 48 hours.",
    ]);
    expect(cosine(question!, rule!)).toBeGreaterThan(thresholdFor(TEST_EMBEDDING_MODEL));
    expect(cosine(question!, rule!)).toBeGreaterThan(cosine(question!, unrelated!));
  });

  it("can't tell amounts apart, like a real model: the cited rule decides", async () => {
    const [small, large] = await testEmbedder.embed(["Is 5% off allowed?", "Is 50% off allowed?"]);
    expect(cosine(small!, large!)).toBeCloseTo(1, 10);
  });

  it("gives an off-topic question similarity 0 to a policy rule", async () => {
    const [weather, rule] = await testEmbedder.embed(["What is the weather in Lahore?", "Unopened items may be returned within 30 days."]);
    expect(cosine(weather!, rule!)).toBe(0);
  });
});

describe("thresholds and SQL vectors", () => {
  it("has a threshold for each model, and none for an unknown one", () => {
    expect(thresholdFor(TEST_EMBEDDING_MODEL)).toBe(0.25);
    expect(thresholdFor(WORKERS_AI_MODEL)).toBe(0.46);
    expect(() => thresholdFor("another-model")).toThrow(/No similarity threshold/);
  });

  it("writes a vector as pgvector's text form", () => {
    expect(toSqlVector([0.5, -1, 0])).toBe("[0.5,-1,0]");
  });
});
