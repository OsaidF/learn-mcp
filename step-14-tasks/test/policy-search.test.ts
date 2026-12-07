import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasDatabase } from "./db";
import { callTool, rpc } from "./mcp";
import { connect, type Connection } from "./oauth";
import { removeSearchData, type Rule, seedDescribedProducts, seedPolicies } from "./policies";

// search_sales_policy and find_products, end to end through /mcp, with the
// offline test embedder (EMBEDDINGS=test in vitest.config.ts).
//
// Two companies on the shared tier, in the same tables, with the same
// documents and lines but different rules: Oakridge allows 15% off a new
// customer's first order, Pinecrest 10%. Every rule carries its company's
// name, so a passage from the wrong company is easy to spot. (The cross-tier
// version, with one company in its own database, is in
// tests/tenancy/cross-tenant.test.ts.)

type Passage = { document_id: string; title: string; line: number; content: string; similarity: number };
type PolicyResult = { abstained: boolean; passages: Passage[]; message: string; threshold: number };
type ProductResult = { abstained: boolean; products: { name: string; description: string; similarity: number }[]; threshold: number };

const rules = (name: string, newCustomer: string, repeat: string, days: string): Rule[] => [
  { document_id: "discounts", title: "Discounts", line: 5, content: `${name}: a new customer's first order may get at most ${newCustomer} off the catalog price.` },
  { document_id: "discounts", title: "Discounts", line: 6, content: `${name}: a repeat customer may get at most ${repeat} off any order.` },
  { document_id: "returns", title: "Returns and refunds", line: 5, content: `${name}: unopened items may be returned within ${days} of delivery for a refund.` },
];
const OAK = { name: "Oakridge", rules: rules("Oakridge", "15%", "10%", "30 days") };
const PINE = { name: "Pinecrest", rules: rules("Pinecrest", "10%", "7%", "14 days") };

let oak: Connection;
let pine: Connection;
let empty: Connection; // no policies and no product descriptions
let stale: Connection; // policies embedded by another model

const search = async (who: Connection, question: string, extra: Record<string, unknown> = {}) => {
  const result = await callTool(who.accessToken, "search_sales_policy", { question, ...extra });
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return { text: result.content[0]!.text, ...(result.structuredContent as PolicyResult) };
};

beforeAll(async () => {
  if (!hasDatabase) return;
  [oak, pine, empty, stale] = await Promise.all([connect(), connect(), connect(), connect()]);
  await seedPolicies(oak.orgId, OAK.rules);
  await seedPolicies(pine.orgId, PINE.rules);
  await seedPolicies(stale.orgId, OAK.rules.slice(0, 1), "shared", "some-other-model");
  await seedDescribedProducts(oak.orgId, [
    { name: "Oakridge Oat Milk", description: "Dairy-free oat milk; keep refrigerated once opened." },
    { name: "Oakridge Paper Cups", description: "Paper cups for hot takeaway drinks." },
  ]);
  await seedDescribedProducts(pine.orgId, [{ name: "Pinecrest Whole Milk", description: "Fresh milk; keep refrigerated." }]);
});

afterAll(async () => {
  if (!hasDatabase) return;
  await removeSearchData([oak, pine, empty, stale].map((c) => c.orgId));
});

describe.skipIf(!hasDatabase)("search_sales_policy", () => {
  it("is read-only, and asks only for the question", async () => {
    const { result } = await rpc<{ tools: { name: string; inputSchema: { properties: object }; annotations: unknown }[] }>(oak.accessToken, "tools/list", {});
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = result!.tools.find((t) => t.name === name)!;
      expect(tool.annotations, name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      // Nothing in the input can name a company or a user.
      expect(Object.keys(tool.inputSchema.properties), name).toHaveLength(1);
    }
  });

  it("returns the company's own rule, cited by document and line, closest first", async () => {
    const result = await search(oak, "How much off can I give a new client?");
    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages.length).toBeLessThanOrEqual(3);
    expect(result.passages[0]).toMatchObject({ document_id: "discounts", title: "Discounts", line: 5 });
    expect(result.passages[0]!.content).toContain("15%");
    const scores = result.passages.map((p) => p.similarity);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    for (const score of scores) expect(score).toBeGreaterThanOrEqual(result.threshold);
    expect(result.text).toContain("Discounts, line 5");
  });

  it("answers the same question with each company's own rule", async () => {
    const [mine, theirs] = await Promise.all([search(oak, "Can a new customer get a discount?"), search(pine, "Can a new customer get a discount?")]);
    expect(mine.passages[0]!.content).toContain("Oakridge");
    expect(mine.passages[0]!.content).toContain("15%");
    expect(theirs.passages[0]!.content).toContain("Pinecrest");
    expect(theirs.passages[0]!.content).toContain("10%");
  });

  it("never returns another company's passage, even when asked with that passage's exact words", async () => {
    for (const [me, mine, other] of [
      [oak, OAK, PINE],
      [pine, PINE, OAK],
    ] as const) {
      for (const rule of other.rules) {
        // The other company's rule word for word: its own passage would be a
        // perfect match (similarity 1), if the search could see it.
        const result = await search(me, rule.content, { org_id: "anything", company_id: "anything" });
        for (const passage of result.passages) {
          expect(passage.content, `${mine.name} asked "${rule.content}"`).toContain(mine.name);
          expect(passage.content).not.toContain(other.name);
          expect(passage.similarity).toBeLessThan(1);
        }
        expect(result.text).not.toContain(`${other.name}:`);
      }
    }
  }, 60_000);

  it("abstains when nothing is close enough: no passages, and a message to say the policies don't cover it", async () => {
    const result = await search(oak, "What is the weather in Lahore tomorrow?");
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(result.message).toMatch(/policies don't cover it/);
    expect(result.text).toBe(result.message);
  });

  it("says so when the company has no policies, instead of answering", async () => {
    const result = await callTool(empty.accessToken, "search_sales_policy", { question: "Can a new customer get a discount?" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no sales policies loaded/);
  });

  it("refuses to compare a question with passages embedded by another model", async () => {
    const result = await callTool(stale.accessToken, "search_sales_policy", { question: "Can a new customer get a discount?" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/embedded with some-other-model, not test-lexicon-v1/);
  });

  it("refuses an empty or overlong question", async () => {
    for (const question of ["", "x".repeat(501)]) {
      const result = await callTool(oak.accessToken, "search_sales_policy", { question });
      expect(result.isError, JSON.stringify(question.slice(0, 10))).toBe(true);
    }
  });
});

describe.skipIf(!hasDatabase)("find_products", () => {
  const find = async (who: Connection, description: string) => {
    const result = await callTool(who.accessToken, "find_products", { description });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    return result.structuredContent as ProductResult;
  };

  it("finds the company's own products by meaning, not by name", async () => {
    const result = await find(oak, "refrigerated milk");
    expect(result.abstained).toBe(false);
    expect(result.products[0]!.name).toBe("Oakridge Oat Milk");
    for (const product of result.products) expect(product.name).toMatch(/^Oakridge /);
  });

  it("never returns another company's product", async () => {
    // Pinecrest's description word for word.
    const result = await find(oak, "Fresh milk; keep refrigerated.");
    for (const product of result.products) {
      expect(product.name).not.toContain("Pinecrest");
      expect(product.similarity).toBeLessThan(1);
    }
    const theirs = await find(pine, "Dairy-free oat milk; keep refrigerated once opened.");
    for (const product of theirs.products) expect(product.name).not.toContain("Oakridge");
  });

  it("abstains when no description is close enough", async () => {
    expect(await find(oak, "What is the weather in Lahore tomorrow?")).toMatchObject({ abstained: true, products: [] });
  });

  it("says so when the company's products have no descriptions", async () => {
    const result = await callTool(empty.accessToken, "find_products", { description: "refrigerated milk" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no searchable descriptions/);
  });
});
