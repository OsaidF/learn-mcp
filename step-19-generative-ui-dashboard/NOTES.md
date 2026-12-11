# Step 19 notes: Generative UI dashboard

Live server: https://learn-mcp-step-19.osaidfarooqui99.workers.dev/mcp

Step 19 starts from step 18's server and turns its widgets into an intent-driven sales dashboard: the manager asks in plain language, and the model picks which approved parts to show and fills them with live, tenant-scoped data from Neon. The design, with the ten intents, is in [DASHBOARD.md](DASHBOARD.md).

## Where it runs

| | |
| --- | --- |
| Worker | `learn-mcp-step-19` (production only; step 19 has no staging environment) |
| Cloudflare account | a third account, because the second one reached its limit of 10 Hyperdrive configs |
| Neon branch | `step-19` (learn-mcp-3), created from `step-18`; retailer project branch `step-19` |
| Auth database | `learn-mcp-step-19-auth` (D1), copied from step 18's |

## What was built

- **A widget library** (`widgets/shared/components/`): KPI cards, data table, charts (columns, ranked bars, dashed projections), form parts and report parts, with the same props and the host's theme everywhere. All eight widgets are built from it.
- **`show_sales_dashboard`**, a new read-only tool. It takes 1 to 5 panels (`kpis`, `trend`, `forecast`, `top_products`, `top_customers`, `large_orders`, `target_progress`), a period and a comparison, and returns one result shown by one dashboard widget. All the panels are read in one transaction for the caller's company.
- **Widgets for tools that answered only in text:** an answer table (`answer_business_question`), import progress (`get_import_status`) and a draft order card (`view_draft`).
- **`list_orders` gained `min_total`**, so "big orders" is one query.
- **The `monthly-sales-review` skill (version 1.2.0)** now makes one dashboard call instead of four or five separate ones.
- **Evals:** `evals/dashboard-intents.json` has 20 prompts (two per intent) with the expected tool and widget for each. `npm run evals:dashboard` runs them through the Claude API, and [evals/results/dashboard-manual.md](evals/results/dashboard-manual.md) is the sheet for typing them into each client.

## Verified so far

- `npm test` passes: 54 files and 666 tests, including the cross-tenant suite with every dashboard panel, and the new `tests/sales-dashboard.test.ts`, which checks each panel against a seeded company. These ran against the `step-18-dev` branch.
- The eval-set check passes: every case in both eval sets names a real tool, the widget it really shows, and argument values its schema accepts.
- Deployed to production, and `npm run smoke:production` passes.
- The eval company ("Stockroom Eval", a copy of the demo company's data) is set up in production, and both eval accounts connect with the right role.
- **Not yet run:** the 20 prompts in the Claude API (it needs an Anthropic API key in `.dev.vars`) and the manual pass in claude.ai, Claude Desktop and ChatGPT. The findings below come from designing, building and testing the dashboard. The client runs will confirm or correct them, and their results go in the table at the end.

## Generative UI or a fixed UI?

"Generative" here never means the model writes HTML. The model chooses **which** approved parts to show and **with what period**. Every number comes from Neon, every part is a reviewed React component, and stored text is always shown as text. So the question is where letting the model choose the screen helped, and where a screen fixed in advance would have been better.

### Where generative UI worked well

1. **Broad questions asked in many different ways.** "How did we do last quarter?", "where are sales heading?", "give me the November review" and "are we on track?" each need a different set of views, and nobody phrases them the same way twice. A fixed UI would need a page per question, or one crowded page the manager has to search. With panels to choose from, one tool covers all four intents, and the model only picks the panels and the dates.
2. **One screen instead of a pile of widgets.** Before this step, the monthly review made four or five separate calls, so the chat filled with unrelated cards one after another. Now it is one dashboard call, and the result reads as a report. It also works in hosts that show only the latest widget.
3. **Choosing the right focused view.** "Top 10 customers" gets the ranked chart, "which cities?" gets the answer table, and "show me the big orders" gets the orders table. The tool descriptions carry a simple rule (one number, ranking or list goes to a focused tool; anything broader goes to the dashboard), and the model applies it to wording no menu would anticipate.
4. **The same answer in every client.** The dashboard returns structured data with a text summary, so a client without widgets still gets the numbers, and Claude and ChatGPT get the same screen from the same tool.
5. **Safe by construction.** Because the parts are fixed and the data comes from tools, the risks of truly open-ended UI don't arise: no markup from the model, no number the model made up (the forecast is least-squares arithmetic, and it refuses with fewer than four complete months), and nothing from another company (one tenant transaction per dashboard, checked by the cross-tenant suite).

### Where a fixed UI would have been better

1. **Anything that writes.** Submitting a draft order has to go through `submit_draft`'s confirmation, and a widget click can't answer it. The draft card ended up with fixed buttons that send a fixed sentence ("Submit my draft order.") into the chat, and the order form is a plain fixed form. For writes, people need the same controls in the same place every time, and a confirmation that doesn't depend on what the model decides to show.
2. **Progress and status.** The import progress card and the report status card always show the same things: a status, a progress bar and the failed lines. There's nothing for the model to choose, so these are fixed widgets that refresh themselves.
3. **The view someone checks every day.** A manager who opens "this month against target" every morning wants the same layout each day, so the numbers can be compared at a glance. Generative layouts vary by wording: in the eval set, "Give me the November review" and "prepare the month-end review" may get slightly different panels. A fixed, bookmarkable page is also faster and free, because it doesn't need a model call or the tool definitions on each view.
4. **Rules the model shouldn't have to know.** Several decisions had to be fixed on the server rather than left to the model:
   - a whole month compares with the previous whole month, not the previous 30 days (fixing this was a bug fix);
   - a one-month review still shows six months of trend;
   - months with no sales show as 0 rather than disappearing;
   - "large" means the company's own threshold.

   Each one is the kind of choice a fixed UI makes once, and the generative part works only because these are fixed underneath it.
5. **Borderline requests.** Some requests sit between two tools: "big orders" could go to the orders table or to the dashboard's large-orders panel, and "month-end report" to the dashboard or to the year-end report Workflow. A fixed UI never has to guess. Here, the guess is measured by the eval (cases 4a, 4b and 7b), and a wrong one is fixed by rewording a description.
6. **Testing.** Every fixed part is covered by ordinary tests (47 widget tests, panel numbers against seeded data). Whether the model picks the right parts can only be checked with evals, which cost money per run and depend on the client's model and system prompt.

### Conclusion

The best result was a hybrid: **fixed parts, with generative choice of which parts to show**.
- Let the model choose for open questions about how the business is doing (overviews, forecasts, reviews, target checks), where the wording varies and a fixed menu would be crowded or never quite right.
- Keep fixed screens for writes and confirmations, for progress and status, and for anything people check repeatedly and need to compare.
- Keep every business rule (periods, thresholds, comparisons, gaps) in the server, so the model only ever picks *what* to show, never *how* to calculate it.

## Eval results

Fill in after the runs. Pass mark: 17 of 20.

| Run | Date | Passed | Notes |
| --- | --- | --- | --- |
| Claude API (`npm run evals:dashboard`) | | /20 | |
| claude.ai | | /20 | |
| Claude Desktop | | /20 | |
| ChatGPT | | /20 | |

Failures and the description changes tried for them: see the table at the end of [evals/results/dashboard-manual.md](evals/results/dashboard-manual.md).

## Screenshots

`claude.png` and `chatgpt.png` in this folder: the dashboard for "Give me the November sales review" in each client (to add).
