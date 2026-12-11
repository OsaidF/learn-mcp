import { z } from "zod";

// What answer_business_question returns, in a file that imports nothing but
// zod, so the server (src/tools/answer-business-question.ts) and the answer
// table widget (widgets/data-table) share one definition. The server narrows
// `question` to its list of fixed questions; the widget only shows it.

const Cell = z.union([z.string(), z.number(), z.null()]);
export type AnswerCell = z.infer<typeof Cell>;

export const AnswerOutput = z.object({
  question: z.string(),
  title: z.string(),
  period: z.object({
    startDate: z.string().nullable().describe("First day included, or null for the first order."),
    endDate: z.string().nullable().describe("Last day included, or null for the latest order."),
  }),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z.array(z.record(z.string(), Cell)).describe("The answer. Money is in the company's currency, rounded to cents."),
});
export type AnswerOutput = z.infer<typeof AnswerOutput>;
