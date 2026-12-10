import type { Tx } from "./tenant";
import { CreatedOrder } from "../schemas/order-form";

// create_order: one new order and its lines, all in the caller's company's
// transaction (forTenant, mode "write"). Either everything is written or,
// on any error, nothing is: forTenant rolls back on every throw.
//
// Steps, in order:
//   1. Take this company's order-number lock, so two orders created at the
//      same moment can't both pick the same next number.
//   2. Find the customer: exactly one, by name or email.
//   3. Find every product, by name.
//   4. Pick the next order number (SO-1001, SO-1002, ...).
//   5. Insert the order, then its lines. Each line's unit_price is copied
//      from the product's catalog_price inside the INSERT itself, so the
//      price recorded is the catalog price at the moment of the sale, and
//      later catalog changes never touch it (the step 5 design).

/** A request the data can't satisfy: a recoverable error the model can fix and retry. Thrown inside forTenant, so nothing is written. */
export class OrderRejected extends Error {}

export type NewOrder = {
  customer: string;
  items: { product: string; quantity: number }[];
  /** YYYY-MM-DD, or undefined for today (the database's date, UTC). */
  orderDate?: string;
  /**
   * For an order from a bulk import (step 12): which import and CSV line it
   * came from. Stored on the order, where a unique index per company makes
   * sure a queue message delivered twice can never create it twice.
   */
  source?: { importId: string; row: number; ref: string };
  /** A short note (step 16): stored as given, shown as untrusted data, never acted on. */
  note?: string;
};

// Order numbers are SO-<n>, unique per company. A company with none starts at SO-1001.
const FIRST_ORDER_NUMBER = 1001;

export async function createOrder(tx: Tx, order: NewOrder): Promise<CreatedOrder> {
  // 1. A transaction-level advisory lock: released at COMMIT or ROLLBACK, so
  // it works through Hyperdrive and Neon's pooler, where a session-level lock
  // would not. The key is per company: other companies never wait on it.
  await tx.queryForCompany("select pg_advisory_xact_lock(hashtext('stockroom:order-number:' || $1))");

  // 2. The customer, by exact name (any case) or email. Names are unique per
  // company only with their exact case, so "Acme" and "ACME" could both exist.
  const customers = await tx.queryForCompany(
    `select customer_id::text as customer_id, name
       from customers
      where org_id = $1 and (lower(name) = lower($2) or email = lower($2))`,
    [order.customer],
  );
  if (customers.length === 0) {
    // The same words whether the customer doesn't exist or belongs to another
    // company: row-level security hides other companies' rows, and the
    // message must not tell the two apart either (book lesson 19.10).
    throw new OrderRejected(
      `No customer named "${order.customer}" was found. Use the exact name or email of an existing customer ` +
        "(list_orders or get_sales_summary with group_by 'customer' shows them). This tool can't create new customers.",
    );
  }
  if (customers.length > 1) {
    throw new OrderRejected(
      `More than one customer matches "${order.customer}" (${customers.map((c) => c.name).join(", ")}). Use the customer's email instead.`,
    );
  }
  const customer = customers[0]!;

  // 3. The products, by exact name (any case).
  const wanted = order.items.map((item) => item.product.toLowerCase());
  const products = await tx.queryForCompany(
    `select product_id::text as product_id, name
       from products
      where org_id = $1 and lower(name) = any($2::text[])`,
    [wanted],
  );
  const byName = new Map<string, { product_id: string; name: string }[]>();
  for (const p of products) {
    const key = String(p.name).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), { product_id: String(p.product_id), name: String(p.name) }]);
  }
  const unknown = order.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => `"${item.product}"`);
  if (unknown.length > 0) {
    throw new OrderRejected(
      `No product named ${unknown.join(", ")} was found. Use exact product names (get_sales_summary with group_by ` +
        "'product' lists them). Nothing was ordered.",
    );
  }
  const ambiguous = order.items.filter((item) => (byName.get(item.product.toLowerCase())?.length ?? 0) > 1);
  if (ambiguous.length > 0) {
    throw new OrderRejected(
      `More than one product matches ${ambiguous.map((i) => `"${i.product}"`).join(", ")} when case is ignored. ` +
        "Use the product's name with its exact capitals.",
    );
  }
  const lines = order.items.map((item) => ({
    product_id: byName.get(item.product.toLowerCase())![0]!.product_id,
    quantity: item.quantity,
  }));

  // 4. The next order number, while holding the lock.
  const [next] = await tx.queryForCompany(
    `select 'SO-' || (coalesce(max(substring(order_number from '^SO-([0-9]+)$')::bigint), ${FIRST_ORDER_NUMBER - 1}) + 1) as order_number
       from orders
      where org_id = $1`,
  );

  // 5. The order, then its lines with the catalog price copied in.
  const [created] = await tx.queryForCompany(
    `insert into orders (org_id, order_number, customer_id, order_date, source_import_id, source_row, source_ref, note)
     values ($1, $2, $3::bigint, coalesce($4::date, current_date), $5::uuid, $6::int, $7, $8)
     returning order_id::text as order_id, order_number, to_char(order_date, 'YYYY-MM-DD') as order_date, note`,
    [
      next!.order_number,
      customer.customer_id,
      order.orderDate ?? null,
      order.source?.importId ?? null,
      order.source?.row ?? null,
      order.source?.ref ?? null,
      order.note ?? null,
    ],
  );
  const createdLines = await tx.queryForCompany(
    `with inserted as (
       insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, $2::bigint, p.product_id, l.quantity, p.catalog_price
         from json_to_recordset($3::json) as l (product_id bigint, quantity int)
         join products p on p.org_id = $1 and p.product_id = l.product_id
       returning product_id, quantity, unit_price
     )
     select p.name as product, i.quantity,
            i.unit_price::float8 as unit_price,
            round(i.quantity * i.unit_price, 2)::float8 as line_total
       from inserted i
       join products p on p.org_id = $1 and p.product_id = i.product_id
      order by p.name`,
    [created!.order_id, JSON.stringify(lines)],
  );

  const total = createdLines.reduce((sum, line) => sum + Math.round(Number(line.line_total) * 100), 0) / 100;
  return CreatedOrder.parse({
    order_number: created!.order_number,
    order_date: created!.order_date,
    customer: customer.name,
    lines: createdLines,
    total,
    note: created!.note ?? null,
  });
}
