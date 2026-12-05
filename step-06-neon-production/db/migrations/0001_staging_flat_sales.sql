-- 0001: the spreadsheet, exactly as the demo company kept it.
--
-- One row per order line, and every row repeats who bought (name, email,
-- city) and what they bought (name, category, price). This is the "before"
-- picture: later migrations normalize it into customers, categories, products,
-- orders and order_items (1NF, then 2NF, then 3NF).
--
-- It lives in its own schema, staging, so the messy import is never mistaken
-- for the real tables in public.

create schema staging;

create table staging.flat_sales (
  -- The row's number in the spreadsheet. The only thing that identifies a row:
  -- nothing else here is unique (an order has several lines).
  row_number       integer primary key,
  -- The company (tenant) whose spreadsheet this is. Every business row in this
  -- bootcamp carries one, even in staging.
  org_id           text    not null,
  order_number     text    not null,
  order_date       date    not null,
  customer_name    text    not null,
  customer_email   text    not null,
  customer_city    text    not null,
  -- Imported as text, as the spreadsheet had them, because a few cells hold
  -- several values ("Oat Milk 1L (6-pack); Paper Cups 12oz (50)"). Typed
  -- columns come with first normal form.
  product_name     text    not null,
  product_category text    not null,
  unit_price       text    not null,
  quantity         text    not null
);

comment on table staging.flat_sales is
  'The demo company''s sales spreadsheet as imported: one row per order line, customer and product details repeated on every row. Kept to show why the normalized tables exist.';

-- A pseudo-random number in [0, modulo) that is the same on every run, so every
-- Neon branch gets exactly the same spreadsheet. Lives only for this session.
create function pg_temp.pick(seed text, modulo integer) returns integer
language sql immutable
return abs(('x' || substr(md5(seed), 1, 8))::bit(32)::integer) % modulo;

with
customers (customer_no, name, email, city) as (
  values
    (1,  'Harbor Lane Café',         'orders@harborlanecafe.com',     'Seattle'),
    (2,  'Bean There Coffee House',   'buying@beanthere.coffee',       'Portland'),
    (3,  'The Daily Grind',           'manager@dailygrind.co',         'Spokane'),
    (4,  'Copperline Roasters',       'ops@copperline.com',            'Boise'),
    (5,  'Morning Ritual',            'hello@morningritual.cafe',      'Tacoma'),
    (6,  'Little Owl Bakery',         'orders@littleowlbakery.com',    'Eugene'),
    (7,  'Northside Diner',           'purchasing@northsidediner.com', 'Salem'),
    (8,  'Cedar & Steam',             'team@cedarandsteam.com',        'Bellevue'),
    (9,  'Paper Moon Tea Room',       'tea@papermoon.shop',            'Olympia'),
    (10, 'Two Rivers Kitchen',        'kitchen@tworivers.us',          'Vancouver'),
    (11, 'Bluebird Breakfast Club',   'orders@bluebirdclub.com',       'Bend'),
    (12, 'Station 9 Espresso',        'station9@espressomail.com',     'Everett'),
    (13, 'Fern Street Deli',          'deli@fernstreet.com',           'Yakima'),
    (14, 'Gather Coworking',          'facilities@gather.work',        'Seattle'),
    (15, 'Sunrise Hotel Lobby Bar',   'fnb@sunrisehotel.com',          'Portland'),
    (16, 'Crumb & Co.',               'orders@crumbandco.com',         'Kent'),
    (17, 'Lantern Bookshop Café',     'cafe@lanternbooks.com',         'Corvallis'),
    (18, 'Riverside Juice Bar',       'juice@riversidejuice.com',      'Redmond'),
    -- Ordered once all year: deleting that one order forgets them entirely.
    (19, 'Copper Kettle Bistro',      'chef@copperkettle.bistro',      'Astoria')
),
products (product_no, name, category, price) as (
  values
    (1,  'Espresso Beans 1kg',          'Coffee',                24.50),
    (2,  'House Blend Beans 1kg',       'Coffee',                19.90),
    (3,  'Decaf Beans 1kg',             'Coffee',                22.00),
    (4,  'Oat Milk 1L (6-pack)',        'Dairy & Alternatives',  14.40),
    (5,  'Whole Milk 2L',               'Dairy & Alternatives',   3.10),
    (6,  'Paper Cups 12oz (50)',        'Disposables',            6.75),
    (7,  'Cup Lids 12oz (100)',         'Disposables',            4.20),
    (8,  'Compostable Straws (200)',    'Disposables',            5.60),
    (9,  'Chai Concentrate 1L',         'Tea',                    9.80),
    (10, 'Green Tea Bags (100)',        'Tea',                   11.25),
    (11, 'Vanilla Syrup 750ml',         'Syrups',                 8.90),
    (12, 'Caramel Syrup 750ml',         'Syrups',                 8.90),
    (13, 'Milk Frothing Jug 600ml',     'Equipment',             18.00),
    (14, 'Grinder Burr Set',            'Equipment',             64.00),
    (15, 'Descaling Tablets (30)',      'Cleaning',              12.50),
    -- Sold once all year: deleting that one order forgets the product too.
    (16, 'Bulk Pallet of Cups (5000)',  'Disposables',          310.00)
),
-- Regular customers order more often: a customer appears in this list once
-- per "share" of the orders they place.
customer_shares (slot, customer_no) as (
  select row_number() over () - 1, customer_no
  from unnest(array[
    1,1,1,1, 2,2,2, 3,3,3, 4,4, 5,5, 6,6, 7,7, 8, 9, 10, 11, 12,12, 13, 14, 15,15, 16, 17, 18
  ]) as customer_no
),
-- 360 orders, spread evenly from 1 December 2025 to 30 November 2026.
orders as (
  select
    n,
    'SO-' || (1000 + n)                                   as order_number,
    date '2025-12-01' + ((n - 1) * 365 / 360)             as order_date,
    case
      when n = 104 then 19                                -- Copper Kettle's only order
      else (select customer_no from customer_shares
            where slot = pg_temp.pick('customer-' || n, (select count(*)::integer from customer_shares)))
    end                                                   as customer_no,
    case when n in (104, 251) then 1
         else 1 + pg_temp.pick('lines-' || n, 3) end      as line_count
  from generate_series(1, 360) as n
),
-- One to three different products per order (stepping by 5 through 15
-- products never repeats one within an order).
lines as (
  select
    o.n, o.order_number, o.order_date, o.customer_no, line_no,
    case
      when o.n = 104 then 14                              -- Copper Kettle: a burr set
      when o.n = 251 then 16                              -- the only bulk pallet
      else 1 + (pg_temp.pick('product-' || o.n, 15) + (line_no - 1) * 5) % 15
    end as product_no,
    case
      when o.n in (104, 251) then 1
      else 1 + pg_temp.pick('qty-' || o.n || '-' || line_no, 12)
    end as quantity
  from orders o
  cross join lateral generate_series(1, o.line_count) as line_no
),
-- What a person would have typed into each row, mistakes included.
typed as (
  select
    l.n, l.order_number, l.order_date, l.line_no,
    c.name  as customer_name,
    c.email as customer_email,
    -- Harbor Lane Café moved in September. Rows typed after that say Tacoma;
    -- nobody went back to fix the old ones. Same customer, two cities.
    case when c.customer_no = 1 and l.order_date >= date '2026-09-01' then 'Tacoma'
         else c.city end as customer_city,
    p.name as product_name,
    -- For two months someone typed "Dairy" instead of "Dairy & Alternatives".
    case when p.product_no = 4 and l.order_date between date '2026-02-01' and date '2026-03-31' then 'Dairy'
         else p.category end as product_category,
    -- A real price rise: espresso beans went up on 1 July. The price on each
    -- line is the price paid that day.
    case when p.product_no = 1 and l.order_date >= date '2026-07-01' then 26.00
         else p.price end as unit_price,
    l.quantity
  from lines l
  join customers c using (customer_no)
  join products p using (product_no)
),
-- A few orders were typed as one row, with every product crammed into one
-- cell: the repeating group that first normal form forbids.
crammed (n) as (values (17), (88), (203), (312)),
spreadsheet_rows as (
  select n, order_number, order_date, line_no, customer_name, customer_email, customer_city,
         product_name, product_category, to_char(unit_price, 'FM9990.00') as unit_price, quantity::text as quantity
  from typed
  where n not in (select n from crammed)
  union all
  select n, order_number, order_date, 1, customer_name, customer_email, customer_city,
         string_agg(product_name, '; ' order by line_no),
         string_agg(product_category, '; ' order by line_no),
         string_agg(to_char(unit_price, 'FM9990.00'), '; ' order by line_no),
         string_agg(quantity::text, '; ' order by line_no)
  from typed
  where n in (select n from crammed)
  group by n, order_number, order_date, customer_name, customer_email, customer_city
)
insert into staging.flat_sales
  (row_number, org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
select
  row_number() over (order by n, line_no),
  -- The demo company. Prompt 5's seed script copies these rows into your own company.
  'demo-company',
  order_number, order_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
from spreadsheet_rows;
