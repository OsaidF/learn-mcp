import type { Tx } from "../db/tenant";
import { REPORT_TOP, type SalesReport } from "../schemas/sales-report";
import { monthsOf, type ReportPeriod, periodDates } from "./period";

// The sales report's arithmetic, in two halves:
//
//   readPage     one page of a year's orders, added up IN SQL by month,
//                product and customer. Returns a few KB, never order rows:
//                a Workflow step may save at most 1 MiB, and on the free
//                plan a step gets 10 ms of CPU, so the database does the work.
//   buildReport  merges every page's totals into the report. Pure: the same
//                pages always give the same report.
//
// Pages split the year by ORDER (keyset on order_date, order_id), and each
// order's lines are read with it, so no order is ever split across two pages:
// adding the pages' order counts, units and revenue gives exact totals.
//
// Money is counted in CENTS, as whole numbers, so adding many pages can't pick
// up floating-point noise (0.1 + 0.2). It becomes currency only in the report.

/** Orders per page. The demo year has ~360 orders, so ~4 pages: enough to watch the run move. */
export const PAGE_SIZE = 100;

/**
 * Pages one run may read, at most: 500 pages is 50,000 orders. Each page is a
 * Workflow step, and the free plan allows 1,024 steps per run.
 */
export const MAX_PAGES = 500;

/** Where the next page starts: just after this order. */
export type PageCursor = { date: string; orderId: string };

type Counts = { orders: number; units: number; cents: number };

/** One page's totals. Plain JSON, so the Workflow can save it as the step's result. */
export type PageTotals = {
  orders: number;
  units: number;
  cents: number;
  months: Record<string, Counts>;
  products: Record<string, Counts & { name: string }>;
  customers: Record<string, Omit<Counts, "units"> & { name: string }>;
};

export type Page = { totals: PageTotals; next: PageCursor | null };

// $1 company (added by tx.queryForCompany), $2 first day of the period, $3 first
// day after it, $4 + $5 the cursor (NULL for the first page), $6 page size.
//
// ONE statement, so the page and its totals come from one snapshot of the data.
// GROUPING SETS adds the page up four ways in one pass: by month, by product,
// by customer, and () for the page as a whole.
const PAGE_SQL = `
  with page as (
    select o.order_id, o.order_date, o.customer_id
      from orders o
     where o.org_id = $1
       and o.order_date >= $2::date and o.order_date < $3::date
       and ($4::date is null or (o.order_date, o.order_id) > ($4::date, $5::bigint))
     order by o.order_date, o.order_id
     limit $6
  ),
  lines as (
    select pg.order_id, pg.order_date, pg.customer_id, oi.product_id, oi.quantity,
           oi.quantity * oi.unit_price as amount
      from page pg
      join order_items oi on oi.org_id = $1 and oi.order_id = pg.order_id
  ),
  last_order as (
    select order_date, order_id from page order by order_date desc, order_id desc limit 1
  )
  select case grouping(to_char(l.order_date, 'YYYY-MM'), l.product_id, l.customer_id)
           when 3 then 'month' when 5 then 'product' when 6 then 'customer' else 'page' end as kind,
         to_char(l.order_date, 'YYYY-MM') as month,
         l.product_id::text as product_id, min(p.name) as product,
         l.customer_id::text as customer_id, min(c.name) as customer,
         count(distinct l.order_id)::int as orders,
         coalesce(sum(l.quantity), 0)::int as units,
         coalesce(round(sum(l.amount) * 100), 0)::float8 as cents,
         (select count(*)::int from page) as page_orders,
         (select to_char(order_date, 'YYYY-MM-DD') from last_order) as last_date,
         (select order_id::text from last_order) as last_id
    from lines l
    join products p  on p.org_id = $1 and p.product_id = l.product_id
    join customers c on c.org_id = $1 and c.customer_id = l.customer_id
   group by grouping sets ((to_char(l.order_date, 'YYYY-MM')), (l.product_id), (l.customer_id), ())`;

/** How many orders the period has, and so how many pages a run will read (at least one, even when empty). */
export async function countOrders(tx: Tx, period: ReportPeriod): Promise<{ orders: number; pages: number }> {
  const { start, end } = periodDates(period);
  const [row] = await tx.queryForCompany(
    "select count(*)::int as orders from orders where org_id = $1 and order_date >= $2::date and order_date < $3::date",
    [start, end],
  );
  const orders = Number(row?.orders ?? 0);
  // A full last page is followed by one more, empty read: that is how a run knows it has finished.
  return { orders, pages: Math.floor(orders / PAGE_SIZE) + 1 };
}

/** Reads and adds up one page of the period's orders, starting after `after` (null for the first page). */
export async function readPage(tx: Tx, period: ReportPeriod, after: PageCursor | null): Promise<Page> {
  const { start, end } = periodDates(period);
  const rows = await tx.queryForCompany(PAGE_SQL, [
    start,
    end,
    after?.date ?? null,
    after?.orderId ?? null,
    PAGE_SIZE,
  ]);

  const totals: PageTotals = { orders: 0, units: 0, cents: 0, months: {}, products: {}, customers: {} };
  for (const row of rows) {
    const counts = { orders: Number(row.orders), units: Number(row.units), cents: Number(row.cents) };
    if (row.kind === "page") Object.assign(totals, counts);
    else if (row.kind === "month") totals.months[String(row.month)] = counts;
    else if (row.kind === "product") totals.products[String(row.product_id)] = { ...counts, name: String(row.product) };
    else if (row.kind === "customer") {
      totals.customers[String(row.customer_id)] = { orders: counts.orders, cents: counts.cents, name: String(row.customer) };
    }
  }

  // A full page may have more after it; a short (or empty) one is the last.
  const first = rows[0];
  const pageOrders = Number(first?.page_orders ?? 0);
  const next = first && pageOrders === PAGE_SIZE && first.last_date && first.last_id
    ? { date: String(first.last_date), orderId: String(first.last_id) }
    : null;
  return { totals, next };
}

const dollars = (cents: number) => Math.round(cents) / 100;

/** Merges every page's totals into the finished report. Pure, so retrying the step that calls it changes nothing. */
export function buildReport(period: ReportPeriod, pages: readonly PageTotals[]): SalesReport {
  const months = new Map<string, Counts>();
  const products = new Map<string, Counts & { name: string }>();
  const customers = new Map<string, Counts & { name: string }>(); // units unused for customers
  let orders = 0;
  let units = 0;
  let cents = 0;

  for (const page of pages) {
    orders += page.orders;
    units += page.units;
    cents += page.cents;
    for (const [month, c] of Object.entries(page.months)) add(months, month, c, {});
    for (const [id, c] of Object.entries(page.products)) add(products, id, c, { name: c.name });
    for (const [id, c] of Object.entries(page.customers)) add(customers, id, { ...c, units: 0 }, { name: c.name });
  }

  // Ties are broken by name, so the same data always ranks the same way.
  const ranked = <T extends { cents: number; name: string }>(map: Map<string, T>) =>
    [...map.values()].sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name));
  const productList = ranked(products);
  const customerList = ranked(customers);
  const restCents = <T extends { cents: number }>(list: T[]) => list.slice(REPORT_TOP).reduce((sum, x) => sum + x.cents, 0);

  return {
    year: Number(period.from_month.slice(0, 4)),
    from_month: period.from_month,
    to_month: period.to_month,
    orders,
    units,
    revenue: dollars(cents),
    products: products.size,
    customers: customers.size,
    // Every month of the period, so a month with no sales shows as a zero, not a gap.
    months: monthsOf(period).map((month) => {
      const c = months.get(month) ?? { orders: 0, units: 0, cents: 0 };
      return { month, orders: c.orders, units: c.units, revenue: dollars(c.cents) };
    }),
    top_products: productList
      .slice(0, REPORT_TOP)
      .map((p) => ({ product: p.name, orders: p.orders, units: p.units, revenue: dollars(p.cents) })),
    other_products: { products: Math.max(productList.length - REPORT_TOP, 0), revenue: dollars(restCents(productList)) },
    top_customers: customerList.slice(0, REPORT_TOP).map((c) => ({ customer: c.name, orders: c.orders, revenue: dollars(c.cents) })),
    other_customers: { customers: Math.max(customerList.length - REPORT_TOP, 0), revenue: dollars(restCents(customerList)) },
    pages: pages.length,
  };
}

function add<T extends Counts>(map: Map<string, T>, key: string, c: Counts, extra: Omit<T, keyof Counts>): void {
  const seen = map.get(key);
  if (seen) {
    seen.orders += c.orders;
    seen.units += c.units;
    seen.cents += c.cents;
  } else {
    map.set(key, { orders: c.orders, units: c.units, cents: c.cents, ...extra } as T);
  }
}
