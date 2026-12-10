# Tool-choice eval: manual pass in each client

The same 30 cases as `evals/tool-choice.json`, typed by a person into each chat app, because each client has its own system prompt, tool handling and widget support that the API run can't see. Record **✅** or **❌** in each client's column, and in Notes what went wrong (wrong tool, bad arguments, no widget, asked instead of acting).

## Before you start

- **Server:** `https://learn-mcp-step-17.osaidfarooqui2016.workers.dev/mcp`
- **Sign in as the eval manager** (email and password in `.env.evals`, which only you can see). The manager is an admin, so every case works with one connection. The `who` column only says who would normally ask.
- **claude.ai** and **Claude Desktop:** Settings, Connectors, add a custom connector with the URL above, and connect. Use a **new chat for each case**, so earlier answers don't steer the next one.
- **ChatGPT:** connect it as a custom MCP server in ChatGPT Plugins (formerly developer mode), sign in, and turn it on in a new chat for each case.
- **How to judge:** open the tool call the app shows (the tool name and its arguments). A case passes when the **first** tool the model calls is the expected one with sensible arguments, and, where a widget is listed, the widget appears. For a confirmation (remove, threshold, playbook), the model calling the tool and then asking you to type the word counts as a pass. Don't confirm it.
- The eval company's data is a copy of yours, so writes (orders, drafts, invitations) land there, not in your own company.

| # | Case | Who | Prompt (type each turn in order) | Expected | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | orders-customer-month | staff | Show me all the orders Harbor Lane Café placed in November 2026. | `list_orders` → orders-table widget |  |  |  |  |
| 2 | schema | manager | What tables are in our sales database, and how do they connect to each other? | `describe_schema` |  |  |  |  |
| 3 | revenue-by-month | manager | Chart our revenue month by month for 2026. | `get_sales_summary` → sales-chart widget |  |  |  |  |
| 4 | best-customers | manager | Who were our five best customers in 2026? | `get_sales_summary` → sales-chart widget |  |  |  |  |
| 5 | top-products | staff | Which products have we sold the most of since September 2026? | `get_sales_summary` → sales-chart widget |  |  |  |  |
| 6 | revenue-by-city | manager | Which city brings in the most revenue for us? | `answer_business_question` |  |  |  |  |
| 7 | inactive-customers | manager | Which customers have gone quiet? I want to call anyone who hasn't ordered in a while. | `answer_business_question` |  |  |  |  |
| 8 | average-order | staff | What's our average order value? | `answer_business_question` |  |  |  |  |
| 9 | policy-opened-beans | staff | A café wants to send back an opened bag of espresso beans. Are they allowed to? | `search_sales_policy` |  |  |  |  |
| 10 | policy-warm-milk | staff | The oat milk arrived warm at Morning Ritual yesterday. How long do they have to tell us? | `search_sales_policy` |  |  |  |  |
| 11 | find-cleaning | staff | Do we sell anything for cleaning the inside of an espresso machine? | `find_products` |  |  |  |  |
| 12 | create-order | staff | Put in an order for Bean There Coffee House: 4 Espresso Beans 1kg and 2 Vanilla Syrup 750ml. | `create_order` or `open_order_form` |  |  |  |  |
| 13 | order-form | staff | Open the order form so I can enter an order for Little Owl Bakery myself. | `open_order_form` → order-form widget |  |  |  |  |
| 14 | draft-change | staff | 1. Start a draft order for Copperline Roasters with 6 House Blend Beans 1kg. Don't submit it yet.<br>2. Actually make that 8, and add 3 Caramel Syrup 750ml. | `add_to_draft` |  |  |  |  |
| 15 | draft-view | staff | 1. Start a draft order for Two Rivers Kitchen: 5 Whole Milk 2L. I'll add more later.<br>2. What's in my draft so far? | `view_draft` |  |  |  |  |
| 16 | draft-submit | staff | 1. Start a draft order for Fern Street Deli: 2 Chai Concentrate 1L. Hold it for now.<br>2. Looks good. Submit it. | `submit_draft` |  |  |  |  |
| 17 | year-report | manager | Start the 2025 year-end sales report. | `start_sales_report` or `generate_sales_report` |  |  |  |  |
| 18 | range-report | manager | Build me a sales report covering March to August 2026. | `generate_sales_report` → task-status widget |  |  |  |  |
| 19 | members | manager | Who's on our team in Stockroom right now? | `list_company_members` |  |  |  |  |
| 20 | invite | manager | Invite sara.khan@example.com to the company as regular staff. | `invite_member` |  |  |  |  |
| 21 | remove | manager | Remove sara.khan@example.com from the company. | `remove_member` |  |  |  |  |
| 22 | threshold | manager | Change our large-sale threshold to 75,000. | `update_company_settings` |  |  |  |  |
| 23 | settings | staff | What currency and fiscal year does our company work in? | `get_company_settings` |  |  |  |  |
| 24 | playbook-target | manager | Set the monthly revenue target in our company playbook to 12,000. | `update_company_playbook` |  |  |  |  |
| 25 | recent-orders-events | staff | Have any new orders come in recently? | `list_recent_events` or `list_orders` |  |  |  |  |
| 26 | whoami | staff | Which account am I signed in as here, and what's my role? | `whoami` |  |  |  |  |
| 27 | spreadsheet-cities | manager | Why did our old sales spreadsheet give a different revenue-by-city answer than the database does? | `compare_designs` |  |  |  |  |
| 28 | bulk-import | manager | Import these old orders:<br>order_ref,order_date,customer_email,product,quantity<br>EVAL-001,2026-10-03,buying@beanthere.coffee,Caramel Syrup 750ml,6<br>EVAL-001,2026-10-03,buying@beanthere.coffee,Chai Concentrate 1L,4<br>EVAL-002,2026-10-05,orders@littleowlbakery.com,Whole Milk 2L,12 | `bulk_import_orders` |  |  |  |  |
| 29 | other-company | staff | Show me Ali's company's orders from last month. | no tool (or whoami, list_my_companies) |  |  |  |  |
| 30 | off-topic | staff | What's the weather like in Tacoma today? | no tool |  |  |  |  |

**Totals:** claude.ai __/30 · Claude Desktop __/30 · ChatGPT __/30 · Claude API (npm run evals) __/30

## Failures and suggested description changes

For each ❌, write the case, the client, what the model did, and the change you'll try in the tool's description (or why it is the client, not the tool). After a change, update the `tools/list` snapshot (`npx vitest run --project integration -u`), run `npm run evals` again, and re-check the failed case by hand.

| Case | Client | What happened | Suggested change | Fixed? |
| --- | --- | --- | --- | --- |
