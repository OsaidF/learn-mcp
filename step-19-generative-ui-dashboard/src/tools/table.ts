import { plainCell } from "./text";

/**
 * Rows as a small Markdown table: the text fallback for hosts that don't read
 * structuredContent, and easy for a model to quote back to the user.
 *
 * Cells often hold stored text (customer names, notes): each becomes one plain
 * line with pipes escaped (plainCell, src/tools/text.ts), so a value can't add
 * rows, headings or hidden words to the text the model reads.
 */
export function markdownTable(columns: string[], rows: Record<string, unknown>[]): string {
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((c) => plainCell(row[c])).join(" | ")} |`),
  ].join("\n");
}
