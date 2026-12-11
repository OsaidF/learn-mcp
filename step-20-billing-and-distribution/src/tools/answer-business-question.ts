import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AnswerOutput as SharedAnswerOutput } from "../schemas/answer";
import { WIDGETS } from "../widgets/resources";
import { getTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { answerQuestion, QUESTIONS, QuestionName } from "../db/questions";
import { withStorageErrors } from "./errors";
import { checkPeriod, EndDate, StartDate } from "./period";
import { markdownTable } from "./table";

const Cell = z.union([z.string(), z.number(), z.null()]);

// The shared shape, with question narrowed to the fixed list.
const AnswerOutput = SharedAnswerOutput.extend({ question: QuestionName });

// The question list goes into the tool description, so the model sees every
// question and what it answers without calling anything first.
const QUESTION_LIST = Object.entries(QUESTIONS)
  .map(([name, q]) => `${name}: ${q.description}`)
  .join(" ");

export function registerAnswerBusinessQuestion(server: McpServer): void {
  // Linked to the answer table widget (step 19); hosts without MCP Apps show the text answer.
  registerAppTool(
    server,
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed, reviewed questions about the user's company's sales: in apps with widgets, a sortable " +
        "table with inline bars; otherwise as text. Pick this for " +
        "questions the sales chart doesn't cover: revenue by city or category, average and largest order, slow " +
        "sellers, customers who stopped ordering or order again and again, and price changes, for example " +
        "'which city brings in the most?' (revenue_by_city) or 'who hasn't ordered since summer?' " +
        "(inactive_customers). For revenue by month, top products or best customers, use get_sales_summary, " +
        "which shows a chart; use monthly_revenue, top_products or best_customers here only when the user wants " +
        "plain text. A question outside this list can't be answered with this tool. " +
        `Questions: ${QUESTION_LIST} ` +
        "Dates are optional (YYYY-MM-DD, both inclusive); leave them out for all time. " +
        "Revenue always uses the price paid on each order line. " +
        "For an overview or several views at once, use show_sales_dashboard. In apps with widgets, the table already shows every row.",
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
      _meta: { ui: { resourceUri: WIDGETS.dataTable.uri } },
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
