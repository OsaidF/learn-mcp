import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { forTenant } from "../db/tenant";
import { COMPARISONS, ComparisonName, compareDesigns } from "../db/comparisons";
import { withStorageErrors } from "./errors";
import { markdownTable } from "./table";

const LabelledValue = z.object({ label: z.string(), value: z.number() });

const CompareDesignsOutput = z.object({
  question: ComparisonName,
  title: z.string(),
  flat: z.array(LabelledValue).describe("The answer from the flat spreadsheet (staging.flat_sales)."),
  normalized: z.array(LabelledValue).describe("The answer from the normalized tables."),
  differences: z
    .array(z.object({ label: z.string(), flat: z.number().nullable(), normalized: z.number().nullable() }))
    .describe("Every label where the two answers disagree; null means the label is missing from that design."),
  anomalies: z
    .array(z.object({ kind: z.string(), examples: z.array(z.string()) }))
    .describe("Anomalies found in the company's flat spreadsheet, with up to five examples each."),
  why: z.string().describe("Why the designs give different answers, in terms of normal forms."),
  hasData: z.boolean().describe("False when the company has no sales in either design yet."),
});

const COMPARISON_LIST = Object.entries(COMPARISONS)
  .map(([name, c]) => `${name}: ${c.description}`)
  .join(" ");

export function registerCompareDesigns(server: McpServer, db: Hyperdrive | undefined): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized database",
      description:
        "Ask the same question of the company's original flat sales spreadsheet and of the normalized tables, " +
        "and report where the answers differ and which anomalies in the spreadsheet cause it (several values in one " +
        "cell, a customer with two cities, a product under two categories, facts known from a single row). " +
        "Use this when the user asks why normalization matters, why the old spreadsheet gave a wrong or odd answer " +
        "(for example a customer with two different cities), or wants to see the difference between the designs. " +
        `Questions: ${COMPARISON_LIST} ` +
        "For ordinary sales questions, use answer_business_question instead: the normalized tables are the source of truth.",
      inputSchema: z.object({
        question: ComparisonName.describe("Which question to ask of both designs."),
      }),
      outputSchema: CompareDesignsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }, ctx) =>
      withStorageErrors("compare_designs", "Try again in a moment.", async () => {
        const caller = getCaller(ctx);
        const result = await forTenant(db, caller, "read", (tx) => compareDesigns(tx, question));

        const differences =
          result.differences.length > 0
            ? markdownTable(["label", "flat", "normalized"], result.differences)
            : "The two designs agree on this question.";
        const anomalies =
          result.anomalies.length > 0
            ? result.anomalies.map((a) => `- ${a.kind}: ${a.examples.join("; ")}`).join("\n")
            : "- none found in this company's spreadsheet";
        const text = !result.hasData
          ? `${result.title}: this company has no sales data in either design yet.`
          : `${result.title}\n\nDifferences (flat spreadsheet vs normalized tables):\n${differences}\n\n` +
            `Anomalies in the spreadsheet:\n${anomalies}\n\nWhy: ${result.why}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { question, ...result },
        };
      }),
  );
}
