import { z } from "zod";
import type { Caller } from "../auth/caller";
import { queryForCompany, type Sql } from "./client";

// Questions compare_designs can ask of both designs: the flat spreadsheet
// (staging.flat_sales) and the normalized tables. Each pair of fixed queries
// returns rows of (label, value), so the two answers can be lined up and
// compared. $1 is always the caller's company.

// A flat row whose product cells hold several values ("5.60; 18.00") can't be
// cast to a number, so the flat queries can only use single-value rows.
const SINGLE_VALUE = "position(';' in f.unit_price) = 0";

type Comparison = { title: string; description: string; flat: string; normalized: string; why: string };

export const COMPARISONS = {
  total_revenue: {
    title: "Total revenue and order lines",
    description: "Total revenue, the order lines it is made of, and the rows the flat design can't total.",
    flat: `
      select 'revenue' as label, coalesce(round(sum(f.unit_price::numeric * f.quantity::int), 2), 0)::float8 as value
        from staging.flat_sales f where f.org_id = $1 and ${SINGLE_VALUE}
      union all
      select 'order lines', count(*)::float8 from staging.flat_sales f where f.org_id = $1 and ${SINGLE_VALUE}
      union all
      select 'rows that can''t be totaled', count(*)::float8 from staging.flat_sales f where f.org_id = $1 and not ${SINGLE_VALUE}`,
    normalized: `
      select 'revenue' as label, coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 as value
        from order_items oi where oi.org_id = $1
      union all
      select 'order lines', count(*)::float8 from order_items oi where oi.org_id = $1
      union all
      select 'rows that can''t be totaled', 0::float8`,
    why:
      "In the flat design some cells hold several products, prices and quantities, which can't be cast to numbers, " +
      "so those rows drop out of every total (a first normal form problem). The normalized design has one value per cell.",
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Revenue per product category in each design.",
    flat: `
      select f.product_category as label, round(sum(f.unit_price::numeric * f.quantity::int), 2)::float8 as value
        from staging.flat_sales f where f.org_id = $1 and ${SINGLE_VALUE}
       group by f.product_category`,
    normalized: `
      select c.name as label, round(sum(oi.quantity * oi.unit_price), 2)::float8 as value
        from order_items oi
        join products p   on p.org_id = oi.org_id and p.product_id = oi.product_id
        join categories c on c.org_id = p.org_id and c.category_id = p.category_id
       where oi.org_id = $1
       group by c.name`,
    why:
      "The flat design stores the category on every sale, so a product typed under two spellings splits its revenue " +
      "across two categories (an update anomaly), and rows with several products in one cell are left out. " +
      "The normalized design stores each product's category once.",
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "Revenue per city in each design.",
    flat: `
      select f.customer_city as label, round(sum(f.unit_price::numeric * f.quantity::int), 2)::float8 as value
        from staging.flat_sales f where f.org_id = $1 and ${SINGLE_VALUE}
       group by f.customer_city`,
    normalized: `
      select cu.city as label, round(sum(oi.quantity * oi.unit_price), 2)::float8 as value
        from order_items oi
        join orders o     on o.org_id = oi.org_id and o.order_id = oi.order_id
        join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       where oi.org_id = $1
       group by cu.city`,
    why:
      "The flat design repeats the customer's city on every row, so a customer who moved is counted in both cities " +
      "(a transitive dependency, broken by third normal form). The normalized design stores each customer's city once, " +
      "so all their revenue is in the city where they are now. Cities whose customers had a row with several products " +
      "in one cell also show less revenue in the flat design, because those rows can't be totaled (a first normal form problem).",
  },
  catalog_counts: {
    title: "How many customers, products and categories",
    description: "Distinct customers, products, categories and cities each design reports.",
    flat: `
      select 'customers' as label, count(distinct f.customer_email)::float8 as value from staging.flat_sales f where f.org_id = $1
      union all
      select 'products', count(distinct f.product_name)::float8 from staging.flat_sales f where f.org_id = $1
      union all
      select 'categories', count(distinct f.product_category)::float8 from staging.flat_sales f where f.org_id = $1
      union all
      select 'customer cities', count(distinct f.customer_city)::float8 from staging.flat_sales f where f.org_id = $1`,
    normalized: `
      select 'customers' as label, count(*)::float8 as value from customers where org_id = $1
      union all
      select 'products', count(*)::float8 from products where org_id = $1
      union all
      select 'categories', count(*)::float8 from categories where org_id = $1
      union all
      select 'customer cities', count(distinct city)::float8 from customers where org_id = $1`,
    why:
      "The flat design has no list of products or categories, only the text typed on each row, so a cell holding " +
      "several products counts as a 'product' of its own and a second spelling counts as another category. " +
      "The normalized design has one row per product and per category.",
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const ComparisonName = z.enum(Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]]);

// Evidence of the flat design's anomalies in the caller's company, found the
// same way for every comparison. Each query returns (detail) rows.
const ANOMALY_CHECKS = [
  {
    kind: "several values in one cell (breaks 1NF)",
    sql: `select f.order_number || ': ' || f.product_name as detail
            from staging.flat_sales f where f.org_id = $1 and not ${SINGLE_VALUE}
           order by f.order_number limit 5`,
  },
  {
    kind: "one customer, several cities (update anomaly)",
    sql: `select f.customer_name || ': ' || string_agg(distinct f.customer_city, ', ') as detail
            from staging.flat_sales f where f.org_id = $1
           group by f.customer_name having count(distinct f.customer_city) > 1
           order by f.customer_name limit 5`,
  },
  {
    kind: "one product, several categories (update anomaly)",
    sql: `select f.product_name || ': ' || string_agg(distinct f.product_category, ', ') as detail
            from staging.flat_sales f where f.org_id = $1 and ${SINGLE_VALUE}
           group by f.product_name having count(distinct f.product_category) > 1
           order by f.product_name limit 5`,
  },
  {
    kind: "customer or product known from a single row (delete anomaly risk)",
    sql: `select 'customer ' || f.customer_name as detail
            from staging.flat_sales f where f.org_id = $1
           group by f.customer_name having count(distinct f.order_number) = 1
          union all
          select 'product ' || f.product_name
            from staging.flat_sales f where f.org_id = $1 and ${SINGLE_VALUE}
           group by f.product_name having count(*) = 1
          order by 1 limit 5`,
  },
] as const;

export type LabelledValue = { label: string; value: number };
export type Difference = { label: string; flat: number | null; normalized: number | null };
export type Anomaly = { kind: string; examples: string[] };

export async function compareDesigns(sql: Sql, caller: Caller, name: ComparisonName) {
  const comparison: Comparison = COMPARISONS[name];
  const [presence, flatRows, normalizedRows, ...anomalyRows] = await Promise.all([
    // Some answers are rows of zeros for a company with no data, so ask directly.
    queryForCompany(
      sql,
      caller,
      `select exists (select 1 from staging.flat_sales where org_id = $1)
           or exists (select 1 from orders where org_id = $1) as has_data`,
    ),
    queryForCompany(sql, caller, comparison.flat),
    queryForCompany(sql, caller, comparison.normalized),
    ...ANOMALY_CHECKS.map((check) => queryForCompany(sql, caller, check.sql)),
  ]);
  const hasData = presence[0]?.has_data === true;

  const flat = toValues(flatRows);
  const normalized = toValues(normalizedRows);

  // Line the two answers up by label and keep every label where they disagree.
  const flatByLabel = new Map(flat.map((row) => [row.label, row.value]));
  const normalizedByLabel = new Map(normalized.map((row) => [row.label, row.value]));
  const labels = [...new Set([...flatByLabel.keys(), ...normalizedByLabel.keys()])].sort();
  const differences: Difference[] = labels
    .map((label) => ({ label, flat: flatByLabel.get(label) ?? null, normalized: normalizedByLabel.get(label) ?? null }))
    .filter((row) => row.flat !== row.normalized);

  const anomalies: Anomaly[] = ANOMALY_CHECKS.map((check, i) => ({
    kind: check.kind,
    examples: (anomalyRows[i] ?? []).map((row) => String(row.detail)),
  })).filter((anomaly) => anomaly.examples.length > 0);

  return { title: comparison.title, why: comparison.why, hasData, flat, normalized, differences, anomalies };
}

function toValues(rows: Record<string, unknown>[]): LabelledValue[] {
  return rows
    .map((row) => ({ label: String(row.label), value: Number(row.value) }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}
