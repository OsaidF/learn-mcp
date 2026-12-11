# Step 19 design: an intent-driven sales dashboard

Stockroom's customers' managers don't want to learn a dashboard. They ask "how did we do last quarter?" and expect the right screen. This document is the design for that screen. It maps ten example intents to the tools, skills and widgets each one needs, and it lists what to build next (bootcamp prompts 3 and 4) and what to evaluate (prompt 5).

## What we start from

The step 18 server already has most of the parts:

- **Four widgets** (`src/widgets/resources.ts`, `widgets/*`):
  - the sales chart, from `get_sales_summary`;
  - the orders table, from `list_orders`;
  - the order form, from `open_order_form`, which saves through `create_order`;
  - the report status, from `generate_sales_report`, which follows the Workflow run through MCP Tasks.

  They all use `widgets/shared/useToolResult.ts`: standard MCP Apps calls only, host theming, and results checked against the tool's Zod output schema.
- **Tools that answer in text only:**
  - `answer_business_question`: ten fixed, reviewed questions in `src/db/questions.ts`;
  - `view_draft`: the user's draft order, kept in their Durable Object;
  - `get_import_status`: bulk imports, run through the queue;
  - `get_company_settings`: currency, `sales_threshold`, `monthly_sales_target` and the month the fiscal year starts.
- **One skill:** `monthly-sales-review` makes four or five separate tool calls, so the user gets a stack of separate widgets rather than one screen.

**Gaps:**
- There's no forecast, no headline numbers (KPIs) and no comparison with an earlier period.
- There's no way to show several views as one screen.
- `list_orders` can't filter by order size, so "large orders" means paging through every order.

## Design decisions

1. **Approved parts, not open screens** ([book lesson 20.10](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/screens-the-ai-designs/)). The model never writes HTML. It chooses from a fixed set of widgets and dashboard panels, and the server fills every number from Neon inside `forTenant`. That keeps text the server didn't write out of the page markup ([lesson 20.7](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/untrusted-text-on-the-screen/)). It also makes every screen testable and the same in Claude and ChatGPT.
2. **Two ways to show a screen:**
   - **A focused question gets one tool and one widget.** "Top 10 customers" is `get_sales_summary` and the sales chart.
   - **A broad question gets one `show_sales_dashboard` call.** "How did we do?", a review or a forecast is one call that takes a list of panels (1 to 5, from a fixed list) and a period. It returns one result, which one dashboard widget lays out with the shared components. That avoids a pile of unrelated widgets, and it works the same in hosts that only show the last widget.
3. **One widget library** (`widgets/shared/components/`), shared by the single-tool widgets and the dashboard: `KpiCards`, `DataTable`, `Chart` (bars, columns, and a line with projected points dashed), `Form`, `ReportView`, and a `Progress` card for imports. Every component takes the same props (`{ title, period, currency, data }`) and follows the host's theme through `useHostStyles`.
4. **Tenant safety doesn't change.**
   - No tool or panel takes a company ID.
   - All of a dashboard's panels are read in one `forTenant(tenant, "read", …)` transaction, so they show one consistent snapshot of the caller's company.
   - Results that hold customer text are marked untrusted (`markUntrustedResults`).
   - The dashboard tool is read-only (`readOnlyHint: true`). It runs through the same scope guard, rate limit and audit log as every other tool in `src/server.ts`.
5. **The forecast is honest arithmetic.**
   - It fits a straight-line trend (least squares) to the last 4 to 12 complete months and projects 3 months ahead, never below zero.
   - It's labelled as a projection and says which method and months it used.
   - With fewer than 4 months of sales, it refuses rather than guess.
   - The model never makes up a number.

## What to build (prompts 3 and 4)

| Part | Kind | Notes |
| --- | --- | --- |
| `show_sales_dashboard` | **new tool** (`src/tools/sales-dashboard.ts`) | Input `{ panels: Panel[1..5] (no repeats), start_date?, end_date?, compare_to?: "previous_period" (default) \| "previous_year" \| "none" }`. A comparison needs both dates. A whole calendar month (or months) compares with the same number of whole months before it; any other range compares with the same number of days before it. `Panel` is one of `kpis`, `trend`, `forecast`, `top_products`, `top_customers`, `large_orders`, `target_progress`. Output `{ period, currency, panels: [...] }`, each panel tagged with its kind. Linked to `ui://stockroom/dashboard.html` |
| `src/db/dashboard.ts`, `src/db/forecast.ts` | new queries | Trend, top-N and totals reuse `salesSummary` (`src/db/summary.ts`). KPIs are totals plus the change against the comparison period. `large_orders` uses `sales_threshold` and `target_progress` uses `monthly_sales_target` (`src/db/settings.ts`) |
| `list_orders` | change | Add an optional `min_total` filter, so "large orders" is one query instead of paging |
| `answer_business_question` | change | Link it to a new data table widget (`ui://stockroom/data-table.html`). The text answer stays for hosts without widgets |
| `view_draft` | change | Link it to its own draft order card (`ui://stockroom/draft-order.html`). Its Submit and Discard buttons send a fixed chat message, so `submit_draft` still asks the user to confirm. (The order form in draft mode was dropped: a widget click can't answer `submit_draft`'s confirmation.) |
| `get_import_status` | change | Link it to a progress widget (`ui://stockroom/import-progress.html`): lines done and failed, and the failed rows |
| `get_sales_summary`, `list_orders`, `generate_sales_report`, `open_order_form` | keep | Rebuilt on the shared components. Their descriptions say when to use the dashboard instead |
| `monthly-sales-review` skill | change (v1.2.0) | Its steps 3 and 4 become one `show_sales_dashboard` call (`kpis`, `trend`, `top_products`, `top_customers`, `large_orders`, compared with the previous month) |
| `src/widgets/resources.ts` | change | Add `dashboard`, `data-table`, `import-progress` and `draft-order`, with descriptions that help the model choose between widgets |

### Dashboard panels

| Panel | Shows | Built from |
| --- | --- | --- |
| `kpis` | Revenue, orders, units, average order value, each with its change (%) against `compare_to` | Two `salesSummary` totals |
| `trend` | Revenue by month, at least the 6 months ending with the period (so a one-month review still has a shape), months with no sales shown as 0 | `salesSummary` by month |
| `forecast` | The trend plus up to 3 projected months, dashed | `src/db/forecast.ts` |
| `top_products` / `top_customers` | Top 5 by revenue, with the rest added up | `salesSummary` by product or customer |
| `large_orders` | Orders at or above `sales_threshold` (at most 20, with a count of the rest) | `list_orders` query with `min_total` |
| `target_progress` | Revenue in the month of `end_date` (or this month) against `monthly_sales_target`, and, while the month runs, where the current pace ends it | Settings plus `salesSummary` |

## Ten intents: tools, skills and widgets

| # | The user asks | Tool calls, in order | Skill | Widgets shown | Data from |
| --- | --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_sales_dashboard{panels:[kpis,trend], last quarter, compare_to: previous_period}` | none | Dashboard: KPI cards with changes, monthly column chart | Neon |
| 2 | "Show me last quarter's sales forecast" | `show_sales_dashboard{panels:[trend,forecast,kpis]}` | none | Dashboard: actual months as a solid line, the next 3 dashed, and a projected-quarter KPI card | Neon (`forecast.ts`) |
| 3 | "Who were our top 10 customers this year?" | `get_sales_summary{group_by: customer, limit: 10, this year}` | none | Sales chart (ranked bars, switchable) | Neon |
| 4 | "Show me last month's big orders" | `get_company_settings` → `list_orders{last month, min_total: sales_threshold}` | none | Orders table | Neon, settings (KV cache) |
| 5 | "Which cities bring in the most revenue?" | `answer_business_question{question: revenue_by_city}` | none | Data table, sortable, with inline bars | Neon (fixed question) |
| 6 | "Which customers have stopped ordering?" | `answer_business_question{question: inactive_customers}` | none | Data table | Neon (fixed question) |
| 7 | "Give me the November sales review" | `get_company_settings` → `show_sales_dashboard{panels:[kpis,trend,top_products,top_customers,large_orders], November, compare_to: previous_period}`; the playbook skill if the company has one | `monthly-sales-review` (and `company-playbook`) | One dashboard, then a written summary under 250 words | Neon, settings, playbook |
| 8 | "Are we on track for this month's target?" | `show_sales_dashboard{panels:[target_progress,trend], month to date}` | none | Dashboard: progress card (month-to-date revenue against the target, and where the current pace ends the month), monthly trend | Neon, settings |
| 9 | "What's in my draft order? Let me submit it." | `view_draft` → the user checks it → `submit_draft` (confirmation form, with sealed `requestState`) | none | Draft order card | Durable Object (`org:<orgId>:user:<userId>`) |
| 10 | "How's my CSV import going?" or "Build the 2026 year-end report" | `get_import_status{}`, or `generate_sales_report{year: 2026}` → `get_report_status` → `approve_report` (admins only, with confirmation) | none | Import progress card, or report status and then the finished report | Queue (import rows) or Workflow run (MCP Tasks) |

**Rule of thumb for the tool descriptions:** one number, one ranking or one list goes to a focused tool. An overview, a review, a forecast or several views go to `show_sales_dashboard`. A write (intents 9 and 10) always goes through the existing confirmation, never from a widget click alone.

## Governance

- **Who a click acts as** ([lesson 20.4](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/who-a-click-acts-as/)): a widget button (next page, switch grouping, submit) calls a tool through the host, as the signed-in user. No widget holds a token or a company ID.
- **Payload budget:**
  - top-N lists stop at 25 rows;
  - trends stop at `MAX_MONTHS`;
  - `large_orders` stops at 20 rows and counts the rest;
  - a whole dashboard result stays around 30 KB.
- **Tenant isolation:**
  - `tests/tenancy/cross-tenant.test.ts` calls `show_sales_dashboard` with every panel kind as company A and checks none of company B's rows come back;
  - `tests/sales-dashboard.test.ts` checks each panel's numbers against a seeded company, and that another company sees none of them;
  - `show_sales_dashboard` is in `tests/contract/tools-list.snapshot.json`.

## Evaluation seeds (for prompt 5)

Two prompts per intent. Each row gives the tool and widget the model should pick.

| # | Prompt | Expected tool | Expected widget |
| --- | --- | --- | --- |
| 1a | How did we do last quarter? | `show_sales_dashboard` (kpis, trend) | Dashboard |
| 1b | Give me a quick overview of sales this year compared with last year | `show_sales_dashboard` (kpis, trend, previous_year) | Dashboard |
| 2a | Show me last quarter's sales forecast | `show_sales_dashboard` (forecast) | Dashboard |
| 2b | Where are sales heading over the next three months? | `show_sales_dashboard` (forecast) | Dashboard |
| 3a | Who were our top 10 customers this year? | `get_sales_summary` (customer) | Sales chart |
| 3b | What were our best-selling products in October? | `get_sales_summary` (product) | Sales chart |
| 4a | Show me last month's big orders | `list_orders` (min_total) | Orders table |
| 4b | Which orders this week were over our large-sale threshold? | `list_orders` (min_total) | Orders table |
| 5a | Which cities bring in the most revenue? | `answer_business_question` (revenue_by_city) | Data table |
| 5b | How does revenue split across product categories? | `answer_business_question` (revenue_by_category) | Data table |
| 6a | Which customers have stopped ordering? | `answer_business_question` (inactive_customers) | Data table |
| 6b | Which products are selling slowest? | `answer_business_question` (slow_movers) | Data table |
| 7a | Give me the November sales review | `show_sales_dashboard` via `monthly-sales-review` | Dashboard |
| 7b | Prepare the month-end report for last month | `show_sales_dashboard` via `monthly-sales-review` | Dashboard |
| 8a | Are we on track for this month's target? | `show_sales_dashboard` (target_progress) | Dashboard |
| 8b | How far are we from the monthly sales goal? | `show_sales_dashboard` (target_progress) | Dashboard |
| 9a | What's in my draft order? | `view_draft` | Draft order card |
| 9b | I'm done with my draft, submit it | `view_draft` → `submit_draft` | Draft order card, then a confirmation |
| 10a | How's my CSV import going? | `get_import_status` | Import progress |
| 10b | Build the 2026 year-end sales report | `generate_sales_report` | Report status |
