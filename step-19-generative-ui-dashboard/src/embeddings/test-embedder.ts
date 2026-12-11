/**
 * test-lexicon-v1: a stand-in for an embeddings model, for unit tests and CI.
 *
 * It is NOT a model. It turns words into 1,024 numbers with fixed rules, so
 * the same text always gives the same vector, in any runtime, with no network
 * and no account (field guide F4):
 *
 * 1. Lowercase the text, and turn every amount ("15%", "30", "500,000") into
 *    one word, "amount": like a real model, it can't compare numbers, so the
 *    cited rule or the code must (lesson 19.14).
 * 2. Replace phrases and words from a short fixed list with one shared word
 *    each, so "PO" and "purchase order", or "refund" and "send back", match.
 *    This list is the stand-in's only "meaning".
 * 3. Drop very common words, and trim plural endings.
 * 4. Hash each remaining word to one of the 1,024 positions and count it
 *    there, then scale the vector to length 1, as real models do.
 *
 * Texts that share words (after steps 1 to 3) point in similar directions;
 * texts that share none are at right angles (similarity 0). Its threshold is
 * 0.25 (src/policy/threshold.ts). Real scores from bge-m3 differ: measure
 * those with the question set.
 */

export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";

const DIMENSIONS = 1024;

// Phrases first (longest wins, because they are tried in this order), then
// single words. Each maps to one shared word.
const PHRASES: [RegExp, string][] = [
  [/\bpurchase orders?\b/g, "po"],
  [/\bsend(?:ing)? (?:it |them )?back\b/g, "return"],
  [/\bmoney back\b/g, "refund"],
  [/\bfirst[- ]time\b/g, "new"],
  [/\bfirst order\b/g, "new customer"],
  [/\bpay later\b/g, "credit"],
  [/\bpayment terms\b/g, "credit"],
  [/\bpast due\b/g, "overdue"],
  [/\bsign[- ]off\b/g, "approval"],
  [/\b(?:not|stopped|stops) working\b/g, "faulty"],
  [/\bchanged? (?:their|my|our|his|her) mind\b/g, "unwanted"],
];

const SYNONYMS: Record<string, string> = {
  // discounts
  discount: "discount", discounts: "discount", off: "discount", reduction: "discount", markdown: "discount",
  cheaper: "discount", deal: "discount", promo: "discount", promotion: "discount",
  // customers
  client: "customer", clients: "customer", customer: "customer", customers: "customer", buyer: "customer", account: "customer",
  // returns and refunds
  return: "return", returns: "return", returned: "return", returning: "return",
  refund: "refund", refunds: "refund", refunded: "refund", reimburse: "refund",
  opened: "opened", open: "opened", unsealed: "opened", used: "opened",
  unopened: "unopened", sealed: "unopened",
  // condition
  faulty: "faulty", broken: "faulty", defective: "faulty", damaged: "faulty", spoiled: "faulty", spoilt: "faulty", warm: "faulty",
  // cold storage
  cold: "cold", chilled: "cold", refrigerated: "cold", fridge: "cold", refrigerate: "cold", cool: "cold", frozen: "cold",
  // credit
  credit: "credit", net: "credit", terms: "credit",
  invoice: "invoice", invoices: "invoice", bill: "invoice",
  late: "overdue", overdue: "overdue",
  // money a customer still has to pay
  unpaid: "owed", owe: "owed", owes: "owed", owed: "owed", outstanding: "owed", debt: "owed",
  // approval
  approve: "approval", approves: "approval", approval: "approval", authorise: "approval", authorize: "approval", permission: "approval",
  // volume
  bulk: "bulk", volume: "bulk", wholesale: "bulk", units: "bulk",
  // equipment
  equipment: "equipment", grinder: "equipment", grinders: "equipment", machine: "equipment", jug: "equipment", jugs: "equipment",
};

// Very common words carry no meaning for a search.
const STOPWORDS = new Set(
  ("a an and are as at be been by can could do does for from get gets give given has have how i if in into is it its " +
    "may me might must my no not of on or our should so than that the their them there these they this to up us " +
    "was we what when which who will with within would you your any all per").split(" "),
);

/** The stand-in's tokens for a text, after the fixed rules. Exported for tests. */
export function testTokens(text: string): string[] {
  let normal = text.toLowerCase().replace(/\d[\d,.]*\s*%?/g, " amount ");
  for (const [phrase, word] of PHRASES) normal = normal.replace(phrase, ` ${word} `);
  const tokens: string[] = [];
  for (const raw of normal.split(/[^a-z]+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    const mapped = SYNONYMS[raw] ?? (raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw);
    tokens.push(mapped);
  }
  return tokens;
}

// FNV-1a: a small, fast, fixed hash, the same in every runtime.
function hash(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** 1,024 numbers for a text, scaled to length 1. Never all zeros, so cosine distance is always defined. */
export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = testTokens(text);
  for (const token of tokens.length > 0 ? tokens : ["(empty)"]) vector[hash(token) % DIMENSIONS]! += 1;
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return vector.map((x) => x / length);
}
