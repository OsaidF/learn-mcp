import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "../auth/caller";
import { forTenant } from "../db/tenant";
import { Design, describeSchema, TableDescription } from "../db/schema-catalog";
import { withStorageErrors } from "./errors";

const DescribeSchemaOutput = z.object({
  design: Design,
  tables: z.array(TableDescription),
});

export function registerDescribeSchema(server: McpServer, db: Hyperdrive | undefined): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Show how the sales database is designed: its tables, columns and types, primary keys, foreign keys, " +
        "UNIQUE and CHECK constraints, each table's purpose, and how many rows the user's company has in each. " +
        "Use this when the user asks how the data is organized, what a table or column means, how tables relate, " +
        "or why the design is normalized. Use 'normalized' (the default) for the five tables the answers come from, " +
        "'flat' for the original spreadsheet, or 'all' to include the 1NF and 2NF tables in between. " +
        "This describes the structure only; to answer a sales question, use answer_business_question.",
      inputSchema: z.object({
        design: Design.default("normalized").describe(
          "'normalized': categories, customers, products, orders, order_items. 'flat': the spreadsheet as imported. " +
            "'all': every table, including the first and second normal form steps.",
        ),
      }),
      outputSchema: DescribeSchemaOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ design }, ctx) =>
      withStorageErrors("describe_schema", "Try again in a moment.", async () => {
        const caller = getCaller(ctx);
        const tables = await forTenant(db, caller, "read", (tx) => describeSchema(tx, design));

        // The text is the fallback for hosts that don't read structuredContent.
        const text = tables
          .map((table) => {
            const columns = table.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
            const keys = table.constraints
              .filter((k) => k.kind !== "check")
              .map((k) => `  ${k.definition}`)
              .join("\n");
            return `${table.table} (${table.rowsInYourCompany} rows in your company): ${table.description}\n  columns: ${columns}\n${keys}`;
          })
          .join("\n\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { design, tables },
        };
      }),
  );
}
