/**
 * Splits a policy document into passages: one numbered rule per passage, each
 * with the line it sits on in the file (book lesson 19.13). A rule is what an
 * answer cites, so a passage holds exactly one rule, and the citation
 * "Discounts, line 5" points at that rule and nothing else.
 *
 * The format (see policies/): a "# Title" line, any lines about the document
 * (owner, effective date), then one rule per line, "1. ...", "2. ...". Lines
 * count from 1 and include the title and blank lines, so a person opening the
 * file finds the cited rule on the cited line.
 *
 * Used by npm run embed and by the add_policy_document tool, so both split a
 * document the same way. It imports nothing, so the Node scripts can use it.
 */

export type Passage = { line: number; content: string };
export type SplitDocument = { title: string; passages: Passage[] };

/** What a document may hold. The database checks the same limits again (migration 0008). */
export const POLICY_LIMITS = { maxChars: 20_000, maxRules: 60, maxRuleChars: 500, maxTitleChars: 200 } as const;

/** The document doesn't follow the format. The message says which line and what to change. */
export class PolicyFormatError extends Error {}

const TITLE = /^#\s+(\S.*)$/;
const RULE = /^\d{1,3}[.)]\s+(\S.*)$/;
const SUBHEADING = /^#{2,6}\s+\S/;

export function splitPolicy(text: string): SplitDocument {
  if (text.length > POLICY_LIMITS.maxChars) {
    throw new PolicyFormatError(`The document is ${text.length} characters; the limit is ${POLICY_LIMITS.maxChars}. Split it into smaller documents.`);
  }
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  let title: string | undefined;
  const passages: Passage[] = [];

  lines.forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    if (text === "") return;
    if (title === undefined) {
      const match = TITLE.exec(text);
      if (!match) throw new PolicyFormatError(`Line ${line}: the first line must be the title, written as "# Title".`);
      title = match[1]!.trim();
      if (title.length > POLICY_LIMITS.maxTitleChars) throw new PolicyFormatError(`The title is longer than ${POLICY_LIMITS.maxTitleChars} characters.`);
      return;
    }
    const rule = RULE.exec(text);
    if (rule) {
      const content = rule[1]!.trim();
      if (content.length > POLICY_LIMITS.maxRuleChars) {
        throw new PolicyFormatError(`Line ${line}: the rule is ${content.length} characters; keep each rule under ${POLICY_LIMITS.maxRuleChars}, one idea per rule.`);
      }
      passages.push({ line, content });
      return;
    }
    // Before the first rule, lines about the document (owner, date) are fine.
    // After it, a line that is neither a rule nor a heading would be part of
    // a rule spread over two lines, which a citation can't point at.
    if (passages.length > 0 && !SUBHEADING.test(text)) {
      throw new PolicyFormatError(`Line ${line} isn't a numbered rule. Write each rule on one line, starting "1. ", "2. ", and so on.`);
    }
  });

  if (title === undefined) throw new PolicyFormatError('The document is empty. Start with a "# Title" line, then numbered rules.');
  if (passages.length === 0) throw new PolicyFormatError('The document has no rules. Write each rule on its own line, starting "1. ", "2. ", and so on.');
  if (passages.length > POLICY_LIMITS.maxRules) {
    throw new PolicyFormatError(`The document has ${passages.length} rules; the limit is ${POLICY_LIMITS.maxRules}. Split it into smaller documents.`);
  }
  return { title, passages };
}

/** SHA-256 of a text, as 64 hex characters: shows when a rule changed after it was embedded. Works in Node and in the Worker. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
