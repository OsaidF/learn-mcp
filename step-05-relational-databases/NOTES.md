# Step 05 notes

**Live MCP URL:** https://learn-mcp-step-05.osaid-mcpserver.workers.dev/mcp

The server's business data moves from KV notes to a sales database on Neon Postgres. It starts as a messy spreadsheet of a year's sales and is normalized one form at a time into five tables. Auth stays in D1.

## Deployment

| Piece | Where |
| --- | --- |
| Worker | `learn-mcp-step-05` on Cloudflare Workers (step 4's Worker stays live beside it) |
| Auth database | D1 `learn-mcp-step-05-auth`, its own, so step 5 never changes step 4's users |
| Business database | Neon project `learn-mcp`, branch `step-05`, all four migrations applied |
| Secrets | `DATABASE_URL` (the `step-05` branch's pooled connection string) and `BETTER_AUTH_SECRET`, uploaded with the first deploy (`wrangler deploy --secrets-file`) so the Worker never ran without them |

## Tools

All five tools are read-only (`readOnlyHint: true`). None accepts SQL, a table name, a company ID or a user ID: the company always comes from the verified token, and every query is fixed SQL in `src/db/` with the company as `$1`.

| Tool | What it does |
| --- | --- |
| `describe_schema` | Tables, columns, keys and constraints from Postgres's own catalog, plus how many rows the caller's company has in each. `design`: `normalized` (default), `flat` or `all` |
| `answer_business_question` | One of ten named questions (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `slow_movers`, `inactive_customers`, `price_changes`, `repeat_customers`), each a fixed parameterized query, with optional dates and a limit |
| `compare_designs` | Runs one question (`total_revenue`, `revenue_by_category`, `revenue_by_city`, `catalog_counts`) against the flat spreadsheet and the normalized tables, and reports the differences and the anomalies behind them |
| `whoami` | The signed-in user, company and role (from step 4) |
| `list_company_members` | The company's members, admins only (from step 4) |

## Neon branches

| Branch | Parent | Used for |
| --- | --- | --- |
| `main` | (root) | Empty. Every step's branch descends from it |
| `step-05` | `main` | The graded branch. The deployed step 5 Worker uses it |
| `step-05-dev` | `step-05` | Experiments and local runs (`.dev.vars`). Can be reset from `step-05` any time |

Step 6 creates `step-06` from `step-05`, so its migrations can never break this step while it is graded.

## Migrations

Numbered SQL files in `db/migrations/`, applied once and in order by `npm run db:migrate` (`scripts/migrate.ts`). Each file runs in a transaction with its row in `public.schema_migrations`, which also stores a checksum: editing a file that has already run is refused, so a change always goes in a new file.

| File | What it does |
| --- | --- |
| `0001_staging_flat_sales.sql` | Loads the spreadsheet into `staging.flat_sales` |
| `0002_first_normal_form.sql` | 1NF: one value per cell → `staging.sales_1nf` |
| `0003_second_normal_form.sql` | 2NF: split by part of the key → `staging.orders_2nf`, `products_2nf`, `order_lines_2nf` |
| `0004_third_normal_form.sql` | 3NF: the real tables in `public`, loaded with the demo company's data |

Other scripts: `npm run db:status` (applied and pending), `npm run db:anomalies` (shows the three anomalies, then rolls back), `npm run db:seed -- <org-id>` (copies the demo data into a company).

## The starting point: the flat spreadsheet

`staging.flat_sales` has 744 rows, one per order line, for 360 orders from 1 December 2025 to 30 November 2026. It belongs to a demo company (`org_id = 'demo-company'`), a distributor of café supplies with 19 customers and 16 products. Every row repeats the customer's name, email and city, and the product's name, category and price.

`npm run db:anomalies` shows its three anomalies:

- **Update anomaly.** Harbor Lane Café has 81 rows in Seattle and 7 in Tacoma, because it moved in September and only new rows say so. Oat Milk is filed under "Dairy" on 10 rows and "Dairy & Alternatives" on 36. Changing a customer's email on only this month's rows leaves two emails for one customer.
- **Insert anomaly.** A new product (Matcha Powder) can't be added before someone buys it: a row must be an order line. The only way in is a fake sale, which adds one order and one customer to every count.
- **Delete anomaly.** Copper Kettle Bistro ordered once and the bulk pallet of cups sold once. Deleting those two cancelled orders forgets the customer's contact details and the product's price entirely: 19 customers become 18, and 16 products become 15.

## First normal form (1NF)

**The rule.** Each cell holds one value, each column has one type, and there are no repeating groups.

**What breaks it.** Three rows cram several products into one cell: `product_name`, `product_category`, `unit_price` and `quantity`. For example, SO-1203 has `'Compostable Straws (200); Milk Frothing Jug 600ml'` with prices `'5.60; 18.00'` and quantities `'11; 4'`. Because of them, those four columns had to be text, so a price couldn't even be added up: totalling the flat table misses $486.60 of revenue.

**The fix (0002).** `staging.sales_1nf` has one row per product per order, with `unit_price numeric(10,2)` and `quantity integer`. `unnest()` walks the four lists side by side, so the second product goes with the second price. The 3 crammed rows become 8 lines, which gives 749 lines in total. The key is `(org_id, order_number, product_name)`, because a product appears at most once in an order.

0002 also fixes 0001: the spreadsheet's primary key was `row_number` alone, which left the company out. It is now `(org_id, row_number)`.

## Second normal form (2NF)

**The rule.** When a table's key has several columns, every other column must depend on the whole key, not on part of it.

**What breaks it.** The key of `sales_1nf` is `(org_id, order_number, product_name)`.

| Column | Depends on | 2NF? |
| --- | --- | --- |
| `order_date`, `customer_name`, `customer_email`, `customer_city` | `order_number` only | ✗ part of the key |
| `product_category` | `product_name` only | ✗ part of the key |
| `unit_price`, `quantity` | this product in this order (the whole key) | ✓ |

**The fix (0003).** One table per thing the facts depend on:

- `staging.orders_2nf`, keyed by `(org_id, order_number)`: date and customer details.
- `staging.products_2nf`, keyed by `(org_id, product_name)`: category.
- `staging.order_lines_2nf`, keyed by `(org_id, order_number, product_name)`: price paid and quantity, with foreign keys to the other two.

**A data-cleaning decision.** Oat Milk had two categories, but a product has one. The migration keeps the spelling used on most rows, "Dairy & Alternatives" (36 rows against 10). Orders needed no such decision: every line of an order agreed on its date and customer. If one ever didn't, the primary key would stop the migration rather than pick one silently.

## Third normal form (3NF)

**The rule.** No column depends on another non-key column. Every fact depends on the key, the whole key, and nothing but the key.

**What breaks it.** In `orders_2nf`, `customer_email` and `customer_city` depend on the customer, not the order: `order_number → customer_name → customer_city` is a chain through a non-key column (a transitive dependency). That chain is why Harbor Lane Café has two cities: its city is stored once per order.

**The fix (0004).** Customers get their own table, and an order points to its customer. Categories get their own table too. Strictly, `product → category` doesn't break 3NF on its own, but a category is shared by many products. Storing its name once, under a UNIQUE constraint, means it can't be spelled two ways and is renamed in one place.

**More data-cleaning decisions.**

- A customer's details come from their newest order, so Harbor Lane Café is in Tacoma.
- A product's `catalog_price` is the most recent price it sold at. Espresso beans are 26.00.

### The copy on purpose: `order_items.unit_price`

`order_items.unit_price` looks like a repeat of `products.catalog_price`, which 3NF forbids. It is kept on purpose because it is a **different fact**: the price agreed on the day of the sale, while the catalog price is today's price. Espresso beans went from 24.50 to 26.00 on 1 July 2026. In the database, 34 lines keep the 24.50 that was paid and 28 lines have 26.00, while the catalog says 26.00. If order lines looked up the catalog price instead, a price change would silently rewrite last year's invoices and revenue.

### The final tables

Every row is owned by a company: `org_id`, the organization ID from Better Auth in step 4. As book lesson 19.7 teaches, **the company is in every key**:

- every primary key starts with `org_id`, for example `(org_id, order_id)`;
- every foreign key includes it, for example `(org_id, customer_id) → customers (org_id, customer_id)`.

So an order can't point at another company's customer. I tested it: inserting an order for `other-co` that references a `demo-company` customer fails with `violates foreign key constraint "orders_org_id_customer_id_fkey"`. `org_id` itself has no foreign key, because companies live in D1, a different database.

| Table | Primary key | Unique | Checks and other rules |
| --- | --- | --- | --- |
| `categories` | `(org_id, category_id)` | `(org_id, name)` | name not blank and trimmed |
| `customers` | `(org_id, customer_id)` | `(org_id, email)` | email lowercase and shaped like an email; name and city not blank |
| `products` | `(org_id, product_id)` | `(org_id, name)` | `catalog_price >= 0`; FK to categories |
| `orders` | `(org_id, order_id)` | `(org_id, order_number)` | `order_date >= 2000-01-01`; FK to customers |
| `order_items` | `(org_id, order_id, product_id)` | — | `quantity > 0`, `unit_price >= 0`; FK to orders (deleting an order deletes its lines) and to products |

Every column is `NOT NULL`. Foreign keys also have indexes, because Postgres doesn't create them automatically.

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "sold as"

    categories {
        text   org_id PK
        bigint category_id PK
        text   name UK "unique per company"
    }
    customers {
        text   org_id PK
        bigint customer_id PK
        text   name
        text   email UK "unique per company, lowercase"
        text   city
    }
    products {
        text    org_id PK, FK
        bigint  product_id PK
        bigint  category_id FK
        text    name UK "unique per company"
        numeric catalog_price "today's price, >= 0"
    }
    orders {
        text   org_id PK, FK
        bigint order_id PK
        text   order_number UK "unique per company"
        bigint customer_id FK
        date   order_date
    }
    order_items {
        text    org_id PK, FK
        bigint  order_id PK, FK
        bigint  product_id PK, FK
        integer quantity "> 0"
        numeric unit_price "price paid that day (copy on purpose)"
    }
```

### Checking the result

| Check | Result |
| --- | --- |
| Lines: 1NF and `order_items` | 749 and 749 |
| Orders, customers, products, categories | 360, 19, 16, 7 |
| Revenue in 1NF and in 3NF | $76,791.60 in both |
| Revenue the flat table can total | $76,305.00 (misses the crammed cells) |
| All four migrations on a fresh branch made from `main` | Applied cleanly; a second run applied nothing |

## Seeding my own company

The demo data belongs to `demo-company`. To see it with my signed-in account, I need my company's ID. `whoami` doesn't show it (only the company name, role and user ID), so I read it from the step 5 auth database, using the user ID that `whoami` gives:

```
npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "select o.id, o.name from member m join organization o on o.id = m.organizationId where m.userId = '<my-user-id>'"
```

Then, with `MIGRATION_DATABASE_URL` set to the `step-05` branch's direct connection string:

```
npm run db:seed -- <my-org-id>
```

Done for my company on `step-05`: 749 order lines and $76,791.60 of revenue, the same as the demo company.

It copies the spreadsheet and the five tables in one transaction. Rows are matched by natural keys (names, emails, order numbers), because my company's rows get their own IDs. Running it again adds nothing.
