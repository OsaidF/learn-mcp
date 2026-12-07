import type { Tx } from "./tenant";

// The pick-lists for the order form (open_order_form): the company's
// customers and products, alphabetical. Both read inside forTenant, so the
// WHERE org_id = $1 and row-level security each keep them to one company.
//
// Each asks for one row more than the limit, to know whether the list is cut
// without a second COUNT query.

export async function listCustomers(tx: Tx, limit: number): Promise<{ rows: { name: string; email: string }[]; more: boolean }> {
  const rows = await tx.queryForCompany(
    `select name, email
       from customers
      where org_id = $1
      order by lower(name), email
      limit $2`,
    [limit + 1],
  );
  return {
    rows: rows.slice(0, limit).map((row) => ({ name: String(row.name), email: String(row.email) })),
    more: rows.length > limit,
  };
}

export async function listProducts(tx: Tx, limit: number): Promise<{ rows: { name: string; catalog_price: number }[]; more: boolean }> {
  const rows = await tx.queryForCompany(
    `select name, catalog_price::float8 as catalog_price
       from products
      where org_id = $1
      order by lower(name)
      limit $2`,
    [limit + 1],
  );
  return {
    rows: rows.slice(0, limit).map((row) => ({ name: String(row.name), catalog_price: Number(row.catalog_price) })),
    more: rows.length > limit,
  };
}
