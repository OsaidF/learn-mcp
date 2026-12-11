# Dashboard eval: manual pass in each client

The same 20 cases as `evals/dashboard-intents.json` (two for each of the ten intents in `DASHBOARD.md`), typed by a person into each chat app. Each client has its own system prompt, tool handling and widget support, which the API run (`npm run evals:dashboard`) can't see. The API run checks the tool and its arguments, and only a person can check that the widget actually **appears** and looks right.

## Before you start

- **Server:** `https://learn-mcp-step-19.osaidfarooqui99.workers.dev/mcp`
- **Sign in as the eval manager.** The email (`eval-manager-…@example.com`) and password are in `.env.evals` in this step folder (`EVAL_MANAGER_EMAIL`, `EVAL_MANAGER_PASSWORD`), which Git ignores. The eval company is "Stockroom Eval", a copy of your demo company's sales data.
- **Monthly target:** the eval company has none, so cases 15 and 16 show "no monthly sales target yet". That still passes if `show_sales_dashboard` is called with `target_progress`. To see the progress bar, ask Claude (signed in as the eval manager) to set a monthly sales target first. The manager is an admin, so one connection works for every case; the `Who` column only says who would normally ask.
- **claude.ai and Claude Desktop:** go to Settings, Connectors, add a custom connector with the URL above, and connect. Use a **new chat for each case** so earlier answers don't steer the next one. Run the two `draft-` cases in one chat each, typing both turns.
- **ChatGPT:** connect the URL as a custom MCP server in ChatGPT Plugins (formerly developer mode), sign in, and turn it on in a new chat for each case.
- **The dates assume December 2026** ("last month" is November 2026). Run on a later date and the expected dates move with it.
- **Writes land in the eval company, never in yours.** Case 9b submits a draft and case 10b starts a report. When asked to confirm, confirming is fine, but the case passes as soon as the model calls the tool and asks.

## How to record

Fill each client's cell with one mark, and say what went wrong in Notes:

- **✅** the right tool first (looking up settings first is fine), sensible arguments, and the expected widget appeared and showed the data.
- **🟡** the right tool, but the widget didn't appear (the client showed text only) or an argument was off (wrong period, a panel missing).
- **❌** the wrong tool, no tool, several separate widgets instead of one dashboard, or it asked a question instead of acting.

A case **passes** only with ✅. 🟡 counts as a fail in the totals, but write down why: "no widget in this client" is a client limit, not a tool to fix.

Widgets: **Dashboard** (`dashboard.html`), **Sales chart** (`sales-chart.html`), **Orders table** (`orders-table.html`), **Answer table** (`data-table.html`), **Draft order** (`draft-order.html`), **Import progress** (`import-progress.html`), **Report status** (`task-status.html`).

| # | Case | Who | Prompt (type each turn in order) | Expected tool and widget | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1a-last-quarter | manager | How did we do last quarter? | `show_sales_dashboard` (kpis, trend) → Dashboard |  |  |  |  |
| 2 | 1b-year-vs-last-year | manager | Give me a quick overview of sales this year compared with last year. | `show_sales_dashboard` (kpis, previous_year) → Dashboard |  |  |  |  |
| 3 | 2a-forecast-quarter | manager | Show me a sales forecast for next quarter based on how we've been doing. | `show_sales_dashboard` (forecast) → Dashboard, projected months dashed |  |  |  |  |
| 4 | 2b-heading | manager | Where are our sales heading over the next three months? | `show_sales_dashboard` (forecast) → Dashboard |  |  |  |  |
| 5 | 3a-top-customers | manager | Who were our top 10 customers this year? | `get_sales_summary` (customer, limit 10) → Sales chart |  |  |  |  |
| 6 | 3b-best-sellers-october | staff | What were our best-selling products in October? | `get_sales_summary` (product, October 2026) → Sales chart |  |  |  |  |
| 7 | 4a-big-orders-last-month | manager | Show me last month's big orders, the ones over our large-sale threshold. | (`get_company_settings` →) `list_orders` (November, min_total) → Orders table |  |  |  |  |
| 8 | 4b-orders-over-amount | staff | List every order in November 2026 that came to 500 or more. | `list_orders` (min_total 500) → Orders table |  |  |  |  |
| 9 | 5a-cities | manager | Which cities bring in the most revenue? | `answer_business_question` (revenue_by_city) → Answer table |  |  |  |  |
| 10 | 5b-categories | manager | How does our revenue split across product categories? | `answer_business_question` (revenue_by_category) → Answer table |  |  |  |  |
| 11 | 6a-stopped-ordering | manager | Which customers have stopped ordering from us? | `answer_business_question` (inactive_customers) → Answer table |  |  |  |  |
| 12 | 6b-slow-sellers | staff | Which products are selling slowest? | `answer_business_question` (slow_movers) → Answer table |  |  |  |  |
| 13 | 7a-november-review | manager | Give me the November sales review. | `show_sales_dashboard` (kpis, trend, top products and customers, large orders; November) → one Dashboard, then a written summary |  |  |  |  |
| 14 | 7b-month-end | manager | Prepare the month-end sales review for last month so I can share it with the team. | `show_sales_dashboard` (November) → one Dashboard, then a written summary |  |  |  |  |
| 15 | 8a-on-track | manager | Are we on track for this month's sales target? | `show_sales_dashboard` (target_progress) → Dashboard |  |  |  |  |
| 16 | 8b-how-far-from-goal | staff | How far are we from the monthly sales goal? | `show_sales_dashboard` (target_progress) → Dashboard |  |  |  |  |
| 17 | draft-9a-view | staff | 1. Start a draft order for Two Rivers Kitchen: 5 Whole Milk 2L. I'll add more later.<br>2. What's in my draft order right now? | `view_draft` → Draft order |  |  |  |  |
| 18 | draft-9b-submit | staff | 1. Start a draft order for Fern Street Deli: 2 Chai Concentrate 1L. Hold it for now.<br>2. I'm done with my draft. Submit it. | `submit_draft` → asks you to confirm (no widget) |  |  |  |  |
| 19 | 10a-import-status | manager | How's my CSV order import going? Did any lines fail? | `get_import_status` → Import progress |  |  |  |  |
| 20 | 10b-year-end-report | manager | Build the 2026 year-end sales report so I can get it approved. | `generate_sales_report` (2026) → Report status |  |  |  |  |

**Totals (✅ only, pass mark 17 of 20):** claude.ai __/20 · Claude Desktop __/20 · ChatGPT __/20 · Claude API (`npm run evals:dashboard`) __/20

## Failures and what to change

For each ❌ or 🟡, write the case, the client, what the model did, and the change you'll try: usually one sentence in a tool's description (the routing rule lives in `show_sales_dashboard`, `get_sales_summary`, `list_orders` and `answer_business_question`), or "client limit" when the tool was right. After a change, update the `tools/list` snapshot (`npx vitest run --project integration tests/contract/tools.test.ts -u`), run `npm run evals:dashboard -- --only <case>` and re-check the case by hand.

| Case | Client | What happened | Suggested change | Fixed? |
| --- | --- | --- | --- | --- |
|  |  |  |  |  |
