import { describe, expect, it } from "vitest";
import { PolicyFormatError, POLICY_LIMITS, sha256Hex, splitPolicy } from "../../src/policy/split";
// The real policy files, read as text when the tests are bundled.
import aliDiscounts from "../../policies/ali/discounts.md?raw";
import osaidCredit from "../../policies/osaid/credit-terms.md?raw";
import osaidDiscounts from "../../policies/osaid/discounts.md?raw";
import osaidReturns from "../../policies/osaid/returns.md?raw";

describe("splitting a policy into one passage per rule", () => {
  it("keeps each rule's real line in the file, counting the title and blank lines", () => {
    const doc = splitPolicy("# Discounts\n\nOwner: Sales manager.\n\n1. First rule.\n2. Second rule.\n");
    expect(doc).toEqual({
      title: "Discounts",
      passages: [
        { line: 5, content: "First rule." },
        { line: 6, content: "Second rule." },
      ],
    });
  });

  it("splits every real policy file, six rules each, starting on line 5", () => {
    for (const text of [osaidDiscounts, osaidReturns, osaidCredit, aliDiscounts]) {
      const doc = splitPolicy(text);
      expect(doc.passages.map((p) => p.line)).toEqual([5, 6, 7, 8, 9, 10]);
    }
  });

  it("gives the two companies different discount limits on the same line", () => {
    expect(splitPolicy(osaidDiscounts).passages[0]!.content).toContain("15%");
    expect(splitPolicy(aliDiscounts).passages[0]!.content).toContain("10%");
  });

  it("allows sub-headings between rules, and Windows line endings", () => {
    const doc = splitPolicy("# Returns\r\n\r\n## Food\r\n1. Opened food can't be returned.\r\n## Equipment\r\n2. Faulty equipment is replaced.\r\n");
    expect(doc.passages).toEqual([
      { line: 4, content: "Opened food can't be returned." },
      { line: 6, content: "Faulty equipment is replaced." },
    ]);
  });

  it("refuses a rule spread over two lines, naming the line", () => {
    expect(() => splitPolicy("# Discounts\n\n1. A long rule\nthat continues here.\n")).toThrow(/Line 4 isn't a numbered rule/);
  });

  it("refuses a document with no title, no rules, or too much", () => {
    expect(() => splitPolicy("1. A rule.")).toThrow(/first line must be the title/);
    expect(() => splitPolicy("# Discounts\n\nJust a paragraph.")).toThrow(/no rules/);
    expect(() => splitPolicy("")).toThrow(PolicyFormatError);
    expect(() => splitPolicy(`# T\n\n1. ${"x".repeat(POLICY_LIMITS.maxRuleChars + 1)}`)).toThrow(/keep each rule under/);
    const many = Array.from({ length: POLICY_LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    expect(() => splitPolicy(`# T\n\n${many}`)).toThrow(/rules; the limit is/);
    expect(() => splitPolicy("x".repeat(POLICY_LIMITS.maxChars + 1))).toThrow(/characters; the limit is/);
  });

  it("fingerprints a rule's text with SHA-256", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
