import { z } from "zod";
import type { Caller } from "../auth/caller";
import { queryForCompany, type Row, type Sql } from "./client";

// The named business questions answer_business_question can run. Each one is
// a fixed SQL query written and reviewed here, with parameters:
//   $1  the caller's company (always; added by queryForCompany)
//   $2  start date, or NULL for "from the first order"
//   $3  end date, or NULL for "up to the last order"
//   $4  how many rows to return (only for questions that rank something)
// The model picks a question by name and may pass dates and a limit. It can
// never send SQL.

// Orders inside the requested period. NULL dates mean "no bound".
const IN_PERIOD = "o.order_date between coalesce($2::date, '-infinity'::date) and coalesce($3::date, 'infinity'::date)";

// Revenue is what was paid: quantity times the price on the order line (the
// price that day), never today's catalog price.
const REVENUE = "round(sum(oi.quantity * oi.unit_price), 2)::float8";

type Question = { title: string; description: string; ranked: boolean; sql: string };

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "Revenue and number of orders for each month, oldest first.",
    ranked: false,
    sql: `
      select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
             count(distinct o.order_id)::int as orders,
             ${REVENUE} as revenue
        from orders o
        join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
       where o.org_id = $1 and ${IN_PERIOD}
       group by 1
       order by 1`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "The products that brought in the most revenue, with units sold.",
    ranked: true,
    sql: `
      select p.name as product, c.name as category,
             sum(oi.quantity)::int as units, ${REVENUE} as revenue
        from order_items oi
        join orders o     on o.org_id = oi.org_id and o.order_id = oi.order_id
        join products p   on p.org_id = oi.org_id and p.product_id = oi.product_id
        join categories c on c.org_id = p.org_id and c.category_id = p.category_id
       where oi.org_id = $1 and ${IN_PERIOD}
       group by p.product_id, p.name, c.name
       order by revenue desc, product
       limit $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    description: "The customers who spent the most, with their number of orders.",
    ranked: true,
    sql: `
      select cu.name as customer, cu.city,
             count(distinct o.order_id)::int as orders, ${REVENUE} as revenue
        from orders o
        join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
        join customers cu   on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       where o.org_id = $1 and ${IN_PERIOD}
       group by cu.customer_id, cu.name, cu.city
       order by revenue desc, customer
       limit $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    description: "Revenue, units and share of total revenue for each category.",
    ranked: false,
    sql: `
      select c.name as category,
             sum(oi.quantity)::int as units, ${REVENUE} as revenue,
             round(100 * sum(oi.quantity * oi.unit_price) / sum(sum(oi.quantity * oi.unit_price)) over (), 1)::float8 as share_percent
        from order_items oi
        join orders o     on o.org_id = oi.org_id and o.order_id = oi.order_id
        join products p   on p.org_id = oi.org_id and p.product_id = oi.product_id
        join categories c on c.org_id = p.org_id and c.category_id = p.category_id
       where oi.org_id = $1 and ${IN_PERIOD}
       group by c.category_id, c.name
       order by revenue desc, category`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "Revenue, customers and orders for each city customers are in now.",
    ranked: false,
    sql: `
      select cu.city,
             count(distinct cu.customer_id)::int as customers,
             count(distinct o.order_id)::int as orders,
             ${REVENUE} as revenue
        from orders o
        join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
        join customers cu   on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       where o.org_id = $1 and ${IN_PERIOD}
       group by cu.city
       order by revenue desc, city`,
  },
  average_order_value: {
    title: "Average order value",
    description: "Number of orders, total revenue, average and largest order, and average lines per order.",
    ranked: false,
    sql: `
      with order_totals as (
        select o.order_id, sum(oi.quantity * oi.unit_price) as total, count(*) as lines
          from orders o
          join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         where o.org_id = $1 and ${IN_PERIOD}
         group by o.order_id
      )
      select count(*)::int as orders,
             coalesce(round(sum(total), 2), 0)::float8 as revenue,
             coalesce(round(avg(total), 2), 0)::float8 as average_order_value,
             coalesce(round(max(total), 2), 0)::float8 as largest_order,
             coalesce(round(avg(lines), 1), 0)::float8 as average_lines_per_order
        from order_totals`,
  },
  slow_movers: {
    title: "Slowest-selling products",
    description: "The products that sold the fewest units (including none) and when each last sold.",
    ranked: true,
    sql: `
      select p.name as product, c.name as category,
             coalesce(sum(sold.quantity), 0)::int as units,
             coalesce(round(sum(sold.quantity * sold.unit_price), 2), 0)::float8 as revenue,
             to_char(max(sold.order_date), 'YYYY-MM-DD') as last_sold
        from products p
        join categories c on c.org_id = p.org_id and c.category_id = p.category_id
        left join (
          select oi.product_id, oi.quantity, oi.unit_price, o.order_date
            from order_items oi
            join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
           where oi.org_id = $1 and ${IN_PERIOD}
        ) sold on sold.product_id = p.product_id
       where p.org_id = $1
       group by p.product_id, p.name, c.name
       order by units, product
       limit $4`,
  },
  inactive_customers: {
    title: "Customers who stopped ordering",
    description:
      "Customers who ordered before the period but not during it. Without a start date, the period is the last 90 days up to the latest order.",
    ranked: true,
    sql: `
      with bounds as (
        select coalesce($2::date, (select max(order_date) from orders where org_id = $1) - 90) as start_date,
               coalesce($3::date, 'infinity'::date) as end_date
      )
      select cu.name as customer, cu.email, cu.city,
             to_char(max(o.order_date), 'YYYY-MM-DD') as last_order,
             count(*)::int as earlier_orders
        from customers cu
        join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
        cross join bounds b
       where cu.org_id = $1 and o.order_date < b.start_date
         and not exists (
           select 1 from orders recent
            where recent.org_id = cu.org_id and recent.customer_id = cu.customer_id
              and recent.order_date between b.start_date and b.end_date)
       group by cu.customer_id, cu.name, cu.email, cu.city
       order by last_order, customer
       limit $4`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    description:
      "Products whose price paid differs from today's catalog price or changed during the period. Shows why each order line keeps the price paid that day.",
    ranked: true,
    sql: `
      select p.name as product,
             p.catalog_price::float8 as catalog_price,
             min(oi.unit_price)::float8 as lowest_paid,
             max(oi.unit_price)::float8 as highest_paid,
             (count(*) filter (where oi.unit_price <> p.catalog_price))::int as lines_at_other_price,
             count(*)::int as lines
        from order_items oi
        join orders o   on o.org_id = oi.org_id and o.order_id = oi.order_id
        join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
       where oi.org_id = $1 and ${IN_PERIOD}
       group by p.product_id, p.name, p.catalog_price
      having count(distinct oi.unit_price) > 1 or bool_or(oi.unit_price <> p.catalog_price)
       order by lines_at_other_price desc, product
       limit $4`,
  },
  repeat_customers: {
    title: "Customers who order most often",
    description: "Customers ranked by number of orders, with first and last order and the average days between orders.",
    ranked: true,
    sql: `
      select cu.name as customer,
             count(*)::int as orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') as first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') as last_order,
             round((max(o.order_date) - min(o.order_date))::numeric / nullif(count(*) - 1, 0), 1)::float8 as average_days_between_orders
        from orders o
        join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       where o.org_id = $1 and ${IN_PERIOD}
       group by cu.customer_id, cu.name
       order by orders desc, customer
       limit $4`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];
export const QuestionName = z.enum(QUESTION_NAMES);

export type AnswerOptions = { startDate?: string; endDate?: string; limit: number };

export async function answerQuestion(sql: Sql, caller: Caller, name: QuestionName, options: AnswerOptions): Promise<Row[]> {
  const question: Question = QUESTIONS[name];
  const params: unknown[] = [options.startDate ?? null, options.endDate ?? null];
  // Postgres refuses a parameter the query never uses, so $4 is sent only to
  // the questions that rank.
  if (question.ranked) params.push(options.limit);
  return queryForCompany(sql, caller, question.sql, params);
}
