import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { getSql } from "../db/client";
import { answerQuestion, QUESTIONS, QuestionName } from "../db/questions";
import { toolError, withStorageErrors } from "./errors";
import { markdownTable } from "./table";

const Cell = z.union([z.string(), z.number(), z.null()]);

const AnswerOutput = z.object({
  question: QuestionName,
  title: z.string(),
  period: z.object({
    startDate: z.string().nullable().describe("First day included, or null for the first order."),
    endDate: z.string().nullable().describe("Last day included, or null for the latest order."),
  }),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z.array(z.record(z.string(), Cell)).describe("The answer. Money is in the company's currency, rounded to cents."),
});

// The question list goes into the tool description, so the model sees every
// question and what it answers without calling anything first.
const QUESTION_LIST = Object.entries(QUESTIONS)
  .map(([name, q]) => `${name}: ${q.description}`)
  .join(" ");

export function registerAnswerBusinessQuestion(server: McpServer, databaseUrl: string | undefined): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the user's company's sales from its sales database, by running one of ten " +
        "fixed, reviewed questions. Use this when the user asks about revenue, products, customers, cities, " +
        "order values, prices or who stopped ordering, for example 'who bought the most last month?' " +
        "(best_customers with that month's dates). Pick the closest question; if none fits, say so rather than " +
        `guessing. Questions: ${QUESTION_LIST} ` +
        "Dates are optional (YYYY-MM-DD, both inclusive); leave them out for all time. " +
        "Revenue always uses the price paid on each order line.",
      inputSchema: z.object({
        question: QuestionName.describe("Which question to answer."),
        start_date: z.iso.date().optional().describe("First day to include, YYYY-MM-DD. Leave out for the first order."),
        end_date: z.iso.date().optional().describe("Last day to include, YYYY-MM-DD. Leave out for the latest order."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("How many rows to return for ranked questions (top, best, slowest, inactive, price changes, repeat). 1 to 25."),
      }),
      outputSchema: AnswerOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, start_date, end_date, limit }, ctx) => {
      if (start_date && end_date && start_date > end_date) {
        return toolError(`start_date (${start_date}) is after end_date (${end_date}). Swap them or widen the period.`);
      }
      return withStorageErrors("answer_business_question", "Try again in a moment.", async () => {
        const caller = getCaller(ctx);
        const rows = (await answerQuestion(getSql(databaseUrl), caller, question, {
          startDate: start_date,
          endDate: end_date,
          limit,
        })) as Record<string, z.infer<typeof Cell>>[];
        const title = QUESTIONS[question].title;
        const columns = rows[0] ? Object.keys(rows[0]) : [];
        const period = { startDate: start_date ?? null, endDate: end_date ?? null };
        // inactive_customers has its own default period (the last 90 days), so say so.
        const defaultStart = question === "inactive_customers" ? "90 days before the latest order" : "first order";
        const when =
          start_date || end_date || question === "inactive_customers"
            ? ` (${start_date ?? defaultStart} to ${end_date ?? "latest order"})`
            : " (all time)";

        const text =
          rows.length > 0
            ? `${title}${when}:\n${markdownTable(columns, rows)}`
            : `${title}${when}: no sales recorded for this company in this period. ` +
              "Try a wider period, or check with describe_schema whether the company has any orders.";
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { question, title, period, columns, rows },
        };
      });
    },
  );
}
