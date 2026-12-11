import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POLICY_LIMITS } from "../src/policy/split";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool, rpc, callConfirmed } from "./mcp";
import { connect, type Connection, connectTo } from "./oauth";
import { removeSearchData } from "./policies";

// add_policy_document, end to end through /mcp, with the offline test embedder.

const RETURNS_V1 = [
  "# Returns",
  "",
  "Owner: Customer service lead.",
  "",
  "1. Unopened items may be returned within 30 days of delivery.",
  "2. Opened food and drink items cannot be returned unless they arrived spoiled.",
  "3. Faulty equipment is replaced within 12 months of delivery.",
].join("\n");

const RETURNS_V2 = ["# Returns", "", "1. Unopened items may be returned within 14 days of delivery.", "2. Opened items cannot be returned."].join("\n");

let admin: Connection;
let member: Connection;
let other: Connection;
let full: Connection; // a company already at the document limit

const passagesOf = (who: Connection, documentId: string) =>
  ownerRows(
    "select line, content, embedding_model, (select updated_by from policy_documents d where d.org_id = p.org_id and d.document_id = p.document_id) as updated_by from policy_passages p where org_id = $1 and document_id = $2 order by line",
    [who.orgId, documentId],
  );

beforeAll(async () => {
  if (!hasDatabase) return;
  [admin, member, other, full] = await Promise.all([connect(), connect(), connect(), connect()]);
  // Same company as admin, but with the member role.
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), admin.orgId, member.userId, Date.now())
    .run();
  member = await connectTo(member, admin.orgId);
  // 50 documents (one rule each) for the full company, written directly.
  await asOwner([
    {
      text: `insert into policy_documents (org_id, document_id, title, file, updated_by)
             select $1, 'doc-' || n, 'Document ' || n, 'test', 'test' from generate_series(1, 50) as n`,
      params: [full.orgId],
    },
  ]);
});

afterAll(async () => {
  if (!hasDatabase) return;
  await removeSearchData([admin, other, full].map((c) => c.orgId));
});

describe.skipIf(!hasDatabase)("add_policy_document", () => {
  it("is marked as a write that replaces, safe to repeat, inside the company", async () => {
    const { result } = await rpc<{ tools: { name: string; annotations: unknown }[] }>(admin.accessToken, "tools/list", {});
    expect(result!.tools.find((t) => t.name === "add_policy_document")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("refuses a member with a clear error, and saves nothing", async () => {
    expect((await callTool(member.accessToken, "whoami")).structuredContent).toMatchObject({ orgId: admin.orgId, role: "member" });
    const result = await callConfirmed(member.accessToken, "add_policy_document", { document_id: "returns", text: RETURNS_V1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Forbidden \(403\): only company admins can add or replace policy documents/);
    expect(await passagesOf(admin, "returns")).toEqual([]);
  });

  it("splits the document into one passage per rule, keeping each rule's line, for the admin's company", async () => {
    const result = await callConfirmed(admin.accessToken, "add_policy_document", { document_id: "returns", text: RETURNS_V1 });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toEqual({
      document_id: "returns",
      title: "Returns",
      passages: 3,
      lines: [5, 6, 7],
      replaced: false,
      previous_passages: 0,
      model: "test-lexicon-v1",
    });
    const stored = await passagesOf(admin, "returns");
    expect(stored.map((p) => p.line)).toEqual([5, 6, 7]);
    for (const row of stored) expect(row).toMatchObject({ embedding_model: "test-lexicon-v1", updated_by: admin.userId });

    // Searchable at once, and cited by the new title and line.
    const search = await callTool(admin.accessToken, "search_sales_policy", { question: "Can a customer send back an opened bag of beans?" });
    expect(search.structuredContent?.passages).toEqual(
      expect.arrayContaining([expect.objectContaining({ document_id: "returns", title: "Returns", line: 6 })]),
    );
  });

  it("replaces the whole previous version, in one go", async () => {
    const result = await callConfirmed(admin.accessToken, "add_policy_document", { document_id: "returns", text: RETURNS_V2 });
    expect(result.structuredContent).toMatchObject({ replaced: true, previous_passages: 3, passages: 2, lines: [3, 4] });
    expect(result.content[0]!.text).toMatch(/^Replaced "Returns"/);
    const stored = await passagesOf(admin, "returns");
    expect(stored.map((p) => p.content)).toEqual(["Unopened items may be returned within 14 days of delivery.", "Opened items cannot be returned."]);
    // Sending the same document again leaves the same state (idempotent).
    await callConfirmed(admin.accessToken, "add_policy_document", { document_id: "returns", text: RETURNS_V2 });
    expect((await passagesOf(admin, "returns")).map((p) => p.content)).toEqual(stored.map((p) => p.content));
  });

  it("adds the document to the caller's company only", async () => {
    expect(await passagesOf(other, "returns")).toEqual([]);
    const search = await callTool(other.accessToken, "search_sales_policy", { question: "Can a customer return opened items?" });
    expect(search.isError).toBe(true); // the other company has no policies at all
  });

  it("refuses a document that is too large, with the limit, and saves nothing", async () => {
    const before = await passagesOf(admin, "returns");
    const cases: [string, RegExp][] = [
      [`# Big\n\n1. ${"word ".repeat(POLICY_LIMITS.maxChars / 5)}`, new RegExp(`the limit is ${POLICY_LIMITS.maxChars}`)],
      [`# Many\n\n${Array.from({ length: POLICY_LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`, /rules; the limit is 60/],
      [`# Long\n\n1. ${"x".repeat(POLICY_LIMITS.maxRuleChars + 1)}`, /keep each rule under 500/],
      ["x".repeat(100_001), /too large/],
    ];
    for (const [text, message] of cases) {
      const result = await callConfirmed(admin.accessToken, "add_policy_document", { document_id: "returns", text });
      expect(result.isError, String(message)).toBe(true);
      expect(result.content[0]!.text).toMatch(message);
    }
    expect(await passagesOf(admin, "returns")).toEqual(before);
  });

  it("refuses a document in the wrong shape, naming the line", async () => {
    const result = await callConfirmed(admin.accessToken, "add_policy_document", {
      document_id: "credit",
      text: "# Credit\n\n1. A rule that goes on\nonto a second line.",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Line 4 isn't a numbered rule.*Nothing was saved/);
    expect(await passagesOf(admin, "credit")).toEqual([]);
  });

  it("refuses a bad document ID", async () => {
    const result = await callConfirmed(admin.accessToken, "add_policy_document", { document_id: "../Returns", text: RETURNS_V2 });
    expect(result.isError).toBe(true);
  });

  it("refuses a 51st document, but still replaces an existing one", async () => {
    const added = await callConfirmed(full.accessToken, "add_policy_document", { document_id: "returns", text: RETURNS_V2 });
    expect(added.isError).toBe(true);
    expect(added.content[0]!.text).toMatch(/already has 50 policy documents/);
    const replaced = await callConfirmed(full.accessToken, "add_policy_document", { document_id: "doc-1", text: RETURNS_V2 });
    expect(replaced.structuredContent).toMatchObject({ replaced: true, passages: 2 });
  });
});
