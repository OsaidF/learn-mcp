import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { answerQuestion, QUESTIONS, QuestionName } from "../db/questions";
import { withStorageErrors } from "./errors";
import { checkPeriod, EndDate, StartDate } from "./period";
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

export function registerAnswerBusinessQuestion(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed, reviewed questions about the user's company's sales, as text. Pick this for " +
        "questions the sales chart doesn't cover: revenue by city or category, average and largest order, slow " +
        "sellers, customers who stopped ordering or order again and again, and price changes, for example " +
        "'which city brings in the most?' (revenue_by_city) or 'who hasn't ordered since summer?' " +
        "(inactive_customers). For revenue by month, top products or best customers, use get_sales_summary, " +
        "which shows a chart; use monthly_revenue, top_products or best_customers here only when the user wants " +
        "plain text. Pick the closest question; if none fits, say so rather than guessing. " +
        `Questions: ${QUESTION_LIST} ` +
        "Dates are optional (YYYY-MM-DD, both inclusive); leave them out for all time. " +
        "Revenue always uses the price paid on each order line.",
      inputSchema: z.object({
        question: QuestionName.describe("Which question to answer."),
        start_date: StartDate,
        end_date: EndDate,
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
      const periodError = checkPeriod(start_date, end_date);
      if (periodError) return periodError;
      return withStorageErrors("answer_business_question", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const rows = (await forTenant(tenant, "read", (tx) =>
          answerQuestion(tx, question, { startDate: start_date, endDate: end_date, limit }),
        )) as Record<string, z.infer<typeof Cell>>[];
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
