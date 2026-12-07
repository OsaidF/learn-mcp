-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, every row has the same columns with
-- one type each, and no repeating groups ("product1; product2").
--
-- What breaks it in staging.flat_sales: four rows (SO-1088, SO-1203, SO-1312)
-- cram several products into product_name, product_category, unit_price and
-- quantity, e.g. '5.60; 18.00'. Because of those cells the four columns had to
-- be text, so a price could not even be added up.
--
-- The fix: one row per product per order, with typed columns. The key becomes
-- (org_id, order_number, product_name): a product appears at most once in an
-- order, so those three together identify a line.

-- First, a fix to 0001. Its primary key was the spreadsheet row number alone,
-- which leaves the company out of the key. Every key in this bootcamp starts
-- with org_id (book lesson 19.7), so two companies can each have a "row 1".
alter table staging.flat_sales drop constraint flat_sales_pkey;
alter table staging.flat_sales add primary key (org_id, row_number);

create table staging.sales_1nf (
  org_id           text          not null,
  order_number     text          not null,
  order_date       date          not null,
  customer_name    text          not null,
  customer_email   text          not null,
  customer_city    text          not null,
  product_name     text          not null,
  product_category text          not null,
  -- Typed now that each cell holds one value.
  unit_price       numeric(10,2) not null check (unit_price >= 0),
  quantity         integer       not null check (quantity > 0),
  primary key (org_id, order_number, product_name)
);

comment on table staging.sales_1nf is
  'First normal form: the spreadsheet with one value per cell. Still repeats customer and product details on every line.';

-- Split each crammed cell into its parts. unnest() over several arrays walks
-- them side by side: the 2nd product goes with the 2nd price and 2nd quantity.
-- An ordinary row's cells become one-item arrays, so it passes through as is.
-- If a crammed row had, say, three products but two prices, unnest pads the
-- short list with NULL and the NOT NULL constraints stop the migration.
insert into staging.sales_1nf
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
select
  f.org_id, f.order_number, f.order_date,
  btrim(f.customer_name), lower(btrim(f.customer_email)), btrim(f.customer_city),
  btrim(cell.product_name), btrim(cell.product_category),
  btrim(cell.unit_price)::numeric(10,2), btrim(cell.quantity)::integer
from staging.flat_sales f
cross join lateral unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.product_category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) as cell (product_name, product_category, unit_price, quantity);
