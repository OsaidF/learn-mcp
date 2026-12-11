import { IN_PERIOD } from "./questions";
import type { Tx } from "./tenant";
import { ITEMS_SHOWN, OrderSummary } from "../schemas/orders";

// list_orders: one page of the company's orders, newest first.
//
// Pagination is by keyset, not OFFSET. The cursor holds the last order shown
// (its date and internal id), and the next page asks for orders strictly
// "older" than that pair. Unlike OFFSET, this stays fast on page 100, and an
// order created between two calls can't push a row onto the next page twice.
// (order_date, order_id) is unique, so no two orders tie, and the
// orders_date_idx index (org_id, order_date) keeps it fast.
//
// Parameters:
//   $1  the caller's company (added by tx.queryForCompany)
//   $2  start date or NULL        $3  end date or NULL
//   $4  customer name pattern (ILIKE) or NULL   $5  the same text lowercased, matched exactly against email, or NULL
//   $6  product name pattern (ILIKE) or NULL
//   $7  smallest order total to include (step 19, "large orders") or NULL
//   $8  cursor date or NULL       $9  cursor order id or NULL
//   $10 rows to fetch (page size + 1: the extra row only tells us whether there is a next page)
const LIST_ORDERS_SQL = `
  with page as (
    select o.org_id, o.order_id, o.order_number, o.order_date, o.customer_id, o.note
      from orders o
      join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
     where o.org_id = $1 and ${IN_PERIOD}
       and ($4::text is null or cu.name ilike $4 escape '\\' or cu.email = $5::text)
       and ($6::text is null or exists (
             select 1
               from order_items oi
               join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
              where oi.org_id = o.org_id and oi.order_id = o.order_id and p.name ilike $6 escape '\\'))
       and ($7::numeric is null or (
             select sum(oi.quantity * oi.unit_price)
               from order_items oi
              where oi.org_id = o.org_id and oi.order_id = o.order_id) >= $7::numeric)
       and ($8::date is null or (o.order_date, o.order_id) < ($8::date, $9::bigint))
     order by o.order_date desc, o.order_id desc
     limit $10
  )
  select page.order_id::text as order_key,
         page.order_number,
         to_char(page.order_date, 'YYYY-MM-DD') as order_date,
         cu.name as customer,
         array_agg(oi.quantity || ' × ' || p.name order by p.name) as items,
         sum(oi.quantity)::int as units,
         round(sum(oi.quantity * oi.unit_price), 2)::float8 as total,
         page.note
    from page
    join customers cu   on cu.org_id = page.org_id and cu.customer_id = page.customer_id
    join order_items oi on oi.org_id = page.org_id and oi.order_id = page.order_id
    join products p     on p.org_id = oi.org_id and p.product_id = oi.product_id
   group by page.order_id, page.order_number, page.order_date, page.note, cu.name
   order by page.order_date desc, page.order_id desc`;

// How many orders match the filters in all. Only asked on the first page, so
// the model can say "showing 20 of 360" without paging through everything.
const COUNT_ORDERS_SQL = `
  select count(*)::int as matching
    from orders o
    join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
   where o.org_id = $1 and ${IN_PERIOD}
     and ($4::text is null or cu.name ilike $4 escape '\\' or cu.email = $5::text)
     and ($6::text is null or exists (
           select 1
             from order_items oi
             join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
            where oi.org_id = o.org_id and oi.order_id = o.order_id and p.name ilike $6 escape '\\'))
     and ($7::numeric is null or (
           select sum(oi.quantity * oi.unit_price)
             from order_items oi
            where oi.org_id = o.org_id and oi.order_id = o.order_id) >= $7::numeric)`;

export type OrderFilters = { startDate?: string; endDate?: string; customer?: string; product?: string; minTotal?: number };

/** Where a page ends: the last order shown. */
export type Position = { date: string; orderKey: string };

export async function listOrders(
  tx: Tx,
  filters: OrderFilters,
  limit: number,
  after: Position | undefined,
): Promise<{ orders: OrderSummary[]; last: Position | null; hasMore: boolean; matching: number | null }> {
  const filterParams = [
    filters.startDate ?? null,
    filters.endDate ?? null,
    filters.customer ? `%${escapeLike(filters.customer)}%` : null,
    filters.customer ? filters.customer.toLowerCase() : null,
    filters.product ? `%${escapeLike(filters.product)}%` : null,
    filters.minTotal ?? null,
  ];
  const rows = await tx.queryForCompany(LIST_ORDERS_SQL, [
    ...filterParams,
    after?.date ?? null,
    after?.orderKey ?? null,
    limit + 1,
  ]);
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const lastRow = pageRows.at(-1);

  // Count only on the first page: later pages already know.
  const matching = after ? null : Number((await tx.queryForCompany(COUNT_ORDERS_SQL, filterParams))[0]?.matching ?? 0);

  return {
    orders: pageRows.map((row) => {
      const items = row.items as string[];
      const shown = items.slice(0, ITEMS_SHOWN).join(", ");
      return OrderSummary.parse({
        ...row,
        items: items.length > ITEMS_SHOWN ? `${shown}, +${items.length - ITEMS_SHOWN} more` : shown,
      });
    }),
    last: lastRow ? { date: String(lastRow.order_date), orderKey: String(lastRow.order_key) } : null,
    hasMore,
    matching,
  };
}

/** Makes % and _ (and the escape character) in the user's text match literally in ILIKE. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
