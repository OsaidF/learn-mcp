/**
 * Rows as a small Markdown table: the text fallback for hosts that don't read
 * structuredContent, and easy for a model to quote back to the user.
 */
export function markdownTable(columns: string[], rows: Record<string, unknown>[]): string {
  const cell = (value: unknown) => (value === null || value === undefined ? "" : String(value).replace(/\|/g, "\\|"));
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((c) => cell(row[c])).join(" | ")} |`),
  ].join("\n");
}
