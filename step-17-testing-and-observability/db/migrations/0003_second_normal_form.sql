-- 0003: second normal form (2NF).
--
-- The rule: in a table whose key has several columns, every other column must
-- depend on the WHOLE key, not on part of it.
--
-- What breaks it in staging.sales_1nf, whose key is
-- (org_id, order_number, product_name):
--   - order_date, customer_name, customer_email and customer_city depend only
--     on (org_id, order_number): every line of an order repeats them.
--   - product_category depends only on (org_id, product_name): every sale of a
--     product repeats it, which is how Oat Milk ended up under two categories.
--   - unit_price and quantity depend on the whole key (this product, in this
--     order), so they stay on the line.
--
-- The fix: split by what each fact depends on. Orders, products and order
-- lines become three tables, and each fact is stored where its key is.

create table staging.orders_2nf (
  org_id         text not null,
  order_number   text not null,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null,
  primary key (org_id, order_number)
);

create table staging.products_2nf (
  org_id           text not null,
  product_name     text not null,
  product_category text not null,
  primary key (org_id, product_name)
);

create table staging.order_lines_2nf (
  org_id       text          not null,
  order_number text          not null,
  product_name text          not null,
  unit_price   numeric(10,2) not null check (unit_price >= 0),
  quantity     integer       not null check (quantity > 0),
  primary key (org_id, order_number, product_name),
  -- The foreign keys include org_id, so a line can only point at its own
  -- company's order and product.
  foreign key (org_id, order_number) references staging.orders_2nf (org_id, order_number),
  foreign key (org_id, product_name) references staging.products_2nf (org_id, product_name)
);

comment on table staging.orders_2nf is
  'Second normal form: one row per order. Still repeats the customer''s email and city on every order (fixed in 3NF).';
comment on table staging.products_2nf is 'Second normal form: one row per product, with its category.';
comment on table staging.order_lines_2nf is 'Second normal form: one row per product per order, with what was paid.';

-- One row per order. "select distinct" relies on every line of an order
-- agreeing on its date and customer. If one ever didn't, distinct would give
-- two rows for that order and the primary key would stop the migration,
-- rather than silently picking one.
insert into staging.orders_2nf
select distinct org_id, order_number, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf;

-- One row per product. Here the rows do NOT all agree: Oat Milk was typed as
-- "Dairy" for two months and "Dairy & Alternatives" the rest of the year. A
-- product has one category, so we keep the spelling used on most rows (a data
-- cleaning decision, recorded in NOTES.md). mode() picks the most common value.
insert into staging.products_2nf
select org_id, product_name, mode() within group (order by product_category)
from staging.sales_1nf
group by org_id, product_name;

insert into staging.order_lines_2nf
select org_id, order_number, product_name, unit_price, quantity
from staging.sales_1nf;
