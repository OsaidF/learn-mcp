import { z } from "zod";
import type { Caller } from "../auth/caller";
import { queryForCompany, type Sql } from "./client";

// The tables describe_schema may describe. Only these, from a fixed list:
// nothing the model sends picks a table.
export const DESIGNS = {
  normalized: ["public.categories", "public.customers", "public.products", "public.orders", "public.order_items"],
  flat: ["staging.flat_sales"],
  all: [
    "staging.flat_sales",
    "staging.sales_1nf",
    "staging.orders_2nf",
    "staging.products_2nf",
    "staging.order_lines_2nf",
    "public.categories",
    "public.customers",
    "public.products",
    "public.orders",
    "public.order_items",
  ],
} as const;
export type Design = keyof typeof DESIGNS;
export const Design = z.enum(["normalized", "flat", "all"]);

// Reads the structure from Postgres's own catalog, so the answer always
// matches the migrations that actually ran. $1 is the list of tables.
const CATALOG_SQL = `
  select n.nspname || '.' || c.relname as "table",
         coalesce(obj_description(c.oid, 'pg_class'), '') as description,
         (select json_agg(json_build_object(
                   'name', a.attname,
                   'type', format_type(a.atttypid, a.atttypmod),
                   'nullable', not a.attnotnull,
                   'generated', a.attidentity <> '',
                   'description', coalesce(col_description(c.oid, a.attnum), ''))
                 order by a.attnum)
            from pg_attribute a
           where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
         coalesce((select json_agg(json_build_object(
                   'kind', case k.contype when 'p' then 'primary key' when 'u' then 'unique'
                                          when 'f' then 'foreign key' else 'check' end,
                   'definition', pg_get_constraintdef(k.oid))
                 order by position(k.contype in 'pufc'), k.conname)
            from pg_constraint k
           where k.conrelid = c.oid and k.contype in ('p', 'u', 'f', 'c')), '[]'::json) as constraints
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where c.relkind = 'r' and n.nspname || '.' || c.relname = any($1::text[])
   order by array_position($1::text[], n.nspname || '.' || c.relname)`;

// How many rows of each table belong to the caller's company. A fixed query
// per table, because table names can't be query parameters.
const ROW_COUNTS_SQL = DESIGNS.all.map(
  (table) => `select '${table}' as "table", count(*)::int as rows from ${table} where org_id = $1`,
).join("\nunion all\n");

export const Column = z.object({
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  generated: z.boolean().describe("True when Postgres generates the value (an identity column)."),
  description: z.string(),
});
export const Constraint = z.object({
  kind: z.enum(["primary key", "unique", "foreign key", "check"]),
  definition: z.string().describe("The constraint as Postgres prints it, e.g. FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)."),
});
export const TableDescription = z.object({
  table: z.string().describe("schema.table"),
  description: z.string(),
  rowsInYourCompany: z.number().int(),
  columns: z.array(Column),
  constraints: z.array(Constraint),
});
export type TableDescription = z.infer<typeof TableDescription>;

export async function describeSchema(sql: Sql, caller: Caller, design: Design): Promise<TableDescription[]> {
  const tables = [...DESIGNS[design]];
  const [catalog, counts] = await Promise.all([
    // The structure is the same for every company, so this one query takes no
    // company; the row counts below are the company-scoped part.
    sql.query(CATALOG_SQL, [tables]) as Promise<Record<string, unknown>[]>,
    queryForCompany(sql, caller, ROW_COUNTS_SQL),
  ]);
  const rowsByTable = new Map(counts.map((row) => [String(row.table), Number(row.rows)]));
  return catalog.map((row) =>
    TableDescription.parse({ ...row, rowsInYourCompany: rowsByTable.get(String(row.table)) ?? 0 }),
  );
}
