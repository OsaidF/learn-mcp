import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MULTI_LINE, MULTI_LINE_MESSAGE } from "../schemas/plain-text";
import { existingRuleCount, MAX_DOCUMENTS_PER_COMPANY, otherDocumentCount, replacePolicyDocument } from "../db/policy-documents";
import { forTenant } from "../db/tenant";
import { workerEmbedder } from "../embeddings/worker";
import { describeForLog } from "../log";
import { PolicyFormatError, POLICY_LIMITS, sha256Hex, splitPolicy } from "../policy/split";
import { getTenant, hasRole } from "../tenant/context";
import { adminOnly, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { log } from "../observability/log";

// Lets a company admin add a policy document, or replace one, from the chat
// (book lessons 19.13 and 19.15). The document is split into one passage per
// numbered rule (the same splitter as npm run embed), each rule is embedded
// through the AI binding, and the old version is replaced by the new one in
// ONE transaction, so a search never sees half a document or two versions.
//
// Which documents count is the company's decision: only admins may add one,
// re-checked on every call against their current role.

/** The most text the tool accepts at all. The splitter's own, smaller limit gives the clear error. */
const MAX_INPUT_CHARS = 100_000;

const AddPolicyDocumentOutput = z.object({
  document_id: z.string(),
  title: z.string().describe("Taken from the document's first line, '# Title'."),
  passages: z.number().int().describe("How many rules were stored, one passage each."),
  lines: z.array(z.number().int()).describe("The line of each rule, as search_sales_policy will cite it."),
  replaced: z.boolean().describe("true if an earlier version of this document was replaced."),
  previous_passages: z.number().int().describe("How many rules the replaced version had (0 if it is new)."),
  model: z.string().describe("The embeddings model the rules were embedded with."),
});

export function registerAddPolicyDocument(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admins only)",
      description:
        "Add a sales policy document to the user's company, or replace the current version of one, so search_sales_policy can " +
        "find and cite its rules. Only company admins may use this; for anyone else it returns a permission error. " +
        "The text must start with a '# Title' line, then have one numbered rule per line ('1. ...', '2. ...'); lines about the " +
        `document, such as its owner, may come before the rules. At most ${POLICY_LIMITS.maxRules} rules, each under ` +
        `${POLICY_LIMITS.maxRuleChars} characters, and ${POLICY_LIMITS.maxChars} characters in all. ` +
        "Using an existing document_id replaces that whole document: then it first asks the user to confirm by typing the " +
        "document_id (a form, or a second call with confirmation_token). " +
        "Pass the document exactly as the user gave it; don't write or change rules yourself.",
      inputSchema: z.object({
        document_id: z
          .string()
          .trim()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lowercase letters, digits and hyphens, such as discounts or returns.")
          .describe("A short name for the document, such as discounts. The same name replaces the existing document."),
        text: z
          .string()
          .max(MAX_INPUT_CHARS, `The document is too large: keep it under ${POLICY_LIMITS.maxChars} characters.`)
          .regex(MULTI_LINE, MULTI_LINE_MESSAGE)
          .describe("The whole document: '# Title', then one numbered rule per line."),
        ...ConfirmationFields,
      }),
      outputSchema: AddPolicyDocumentOutput,
      // Replaces the current version (not additive), so destructive; sending
      // the same document again leaves the same state, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const { document_id, text } = input;
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("add_policy_document", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      // Before any work or cost: the caller's role right now, from D1.
      if (!hasRole(tenant, "admin")) return adminOnly("add or replace policy documents");

      // 1. Split. A document in the wrong shape, or too large, stops here.
      let split;
      try {
        split = splitPolicy(text);
      } catch (error) {
        if (error instanceof PolicyFormatError) return toolError(`${error.message} Nothing was saved.`);
        throw error;
      }

      // 2. The company's document limit, before paying to embed anything.
      const limitError = await withStorageErrors("add_policy_document", "Nothing was saved. Try again in a moment.", async () => {
        const others = await forTenant(tenant, "read", (tx) => otherDocumentCount(tx, document_id));
        return others >= MAX_DOCUMENTS_PER_COMPANY ? tooManyDocuments() : null;
      });
      if (limitError) return limitError;

      // 2b. Replacing a document that exists throws its rules away: the user
      //     confirms first (src/confirm/confirmation.ts). A new one is added without asking.
      const existing = await withStorageErrors("add_policy_document", "Nothing was saved. Try again in a moment.", () =>
        forTenant(tenant, "read", (tx) => existingRuleCount(tx, document_id)),
      );
      if (typeof existing !== "number") return existing;
      if (existing > 0) {
        const gate = await confirmBeforeActing(ctx, {
          tool: "add_policy_document",
          args: input,
          summary: `This will replace the policy document "${document_id}": its ${existing} current rule${existing === 1 ? "" : "s"} will be deleted and replaced by the ${split.passages.length} rule${split.passages.length === 1 ? "" : "s"} in "${split.title}". Everyone in the company will get answers from the new version.`,
          word: document_id,
        });
        if (gate) return gate;
      }

      // 3. Embed every rule, outside any transaction, so no database
      //    connection is held while the model works.
      const embedder = workerEmbedder();
      let vectors: number[][];
      try {
        vectors = await embedder.embed(split.passages.map((p) => p.content));
      } catch (error) {
        log.error("add_policy_document: embedding failed", describeForLog(error));
        return toolError("The embeddings model didn't respond, so the document could not be added. Nothing was saved. Try again in a moment.");
      }
      const passages = await Promise.all(
        split.passages.map(async (p, i) => ({ ...p, contentSha256: await sha256Hex(p.content), embedding: vectors[i]! })),
      );

      // 4. Replace the old version with the new one, in one transaction.
      return withStorageErrors("add_policy_document", "Nothing was saved. Try again in a moment.", async () => {
        const result = await forTenant(tenant, "write", async (tx) => {
          // Checked again here, in case another call added documents meanwhile.
          if ((await otherDocumentCount(tx, document_id)) >= MAX_DOCUMENTS_PER_COMPANY) return null;
          return replacePolicyDocument(tx, {
            documentId: document_id,
            title: split.title,
            file: `added with add_policy_document (${document_id})`,
            updatedBy: tenant.userId,
            model: embedder.model,
            passages,
          });
        });
        if (!result) return tooManyDocuments();

        const lines = passages.map((p) => p.line);
        const summary =
          `${result.replaced ? "Replaced" : "Added"} "${split.title}" (${document_id}): ${passages.length} rule${passages.length === 1 ? "" : "s"}, ` +
          `on lines ${lines.join(", ")}` +
          (result.replaced ? `, replacing the previous version's ${result.previousPassages}.` : ".") +
          " search_sales_policy will cite them by this title and line.";
        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            document_id,
            title: split.title,
            passages: passages.length,
            lines,
            replaced: result.replaced,
            previous_passages: result.previousPassages,
            model: embedder.model,
          },
        };
      });
    },
  );
}

function tooManyDocuments() {
  return toolError(
    `This company already has ${MAX_DOCUMENTS_PER_COMPANY} policy documents, the most it may hold. Replace an existing ` +
      "document (use its document_id), or combine documents. Nothing was saved.",
  );
}
