# Billing: plans, limits and the check on every call (step 20)

How Stockroom's sales server charges companies, and why it is built this way. It follows book lesson 17.9 (*How do you charge for a connector?*) and the "Where does the check of who has paid go?" section of lesson 20.15.

## The rules

1. **The server checks who has paid, on every call.** This happens after the token check, the scope check and the per-user rate limits. The check never lives in a tool description, a skill or a widget, because anyone using those can read or change them.
2. **A refusal is a tool error, not an HTTP 403.** The model reads it and can give the person the one link that fixes it.
3. **Payment happens outside the chat**, on Stripe's own page, reached by a link. No widget holds a checkout, and no form asks for card details.
4. **The plan changes only when Stripe's signed webhook says so**, never because a user or the model says they paid.
5. **Screens get no way around paying.** A widget's tool calls go through the same check as the model's.

## The plans

|  | **Free** | **Pro, $29/month** | **Team, $99/month** |
|---|---|---|---|
| Tool calls a month | 300 | 5,000 | 25,000 |
| Searches (`search_sales_policy`, `find_products`, `add_policy_document`: Workers AI) | 50 | 1,000 | 5,000 |
| Sales reports (`start_sales_report`, `generate_sales_report`) | 1 | 10 | 50 |
| Imported order rows (`bulk_import_orders`) | 0 | 10,000 | 100,000 |
| People in the company (`invite_member`) | 3 | 10 | 50 |

- **The month** is the calendar month in UTC. Usage starts from zero at 00:00 UTC on the 1st.
- **Limits are per company.** Every member's calls count against the company's allowance, because the company is what pays. Another company's usage never counts against it.
- **Always free:** `get_my_plan`, `change_plan`, `whoami` and `list_my_companies`. A company that has used everything can still see why and fix it. The per-user rate limits from step 16 still apply to them.
- **An upgrade applies at once** and keeps this month's usage. A cancellation drops the company to Free's limits. Work already queued (an import, a report) stops at its next run-time check.
- **A company with no billing row is on Free**, the safe minimum.
- **The enterprise tier** (a company's own Neon database, step 7) is a separate contract add-on, not one of these plans. Tier says where the data lives; plan says what the company may use.

The plans and meters are defined in [src/billing/plans.ts](src/billing/plans.ts). What each tool uses is in [src/billing/meters.ts](src/billing/meters.ts). A tool without an entry there can't be registered.

## Why these numbers: what the server costs to run

Prices were checked on 2026-12-11 against [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Neon pricing](https://neon.com/pricing).

| What | Price | Per company |
|---|---|---|
| Workers Paid | $5 a month; 10M requests and 30M CPU-ms included | A fixed cost |
| Durable Objects, KV, D1, Queues, Hyperdrive | Large allowances included | Negligible at this size |
| Workflows | 500k steps a month included | About 10 steps per report |
| Workers AI (bge-m3) | 10k neurons a day free, about $0.012 per million tokens | Negligible per search |
| **Neon compute (Launch plan)** | **$0.106 per CU-hour**; scales to zero after 5 idle minutes | **The real cost** (below) |
| Neon storage | $0.35 per GB-month | Cents |
| Stripe | About 2.9% + $0.30 per charge (US cards) | Taken out of the price |

On Cloudflare, a tool call costs about $0.003 per 1,000. Neon is what matters: any call wakes the shared database for at least 5 minutes (0.25 CU × 5 minutes ≈ $0.002), so a steady trickle of calls can keep it awake all month. At 0.25 CU that costs about $19 a month; at 1 CU, about $77. The shared branch's autoscaling is capped at 1 CU.

**The rule behind the limits: one company using its whole plan must not cost more than it pays.**

| Plan | Worst case it can cost | What it brings in after Stripe's fee |
|---|---|---|
| Free | About $0.70 (300 separate wake-ups) | $0 |
| Pro | About $19 (awake all month at 0.25 CU) | $27.86 |
| Team | About $77 (awake all month at 1 CU) | $95.83 |

## Where things live

| What | Where | Why |
|---|---|---|
| The plan, the Stripe events applied to it, and each company's own record of the Checkout sessions it started | Neon: `company_plans`, `stripe_events` and `billing_checkout_sessions` ([migration 0018](db/migrations/0018_billing.sql)), keyed by `org_id` first. Billing rows are never deleted: `DELETE` and `TRUNCATE` are revoked from everyone, the owner too | The source of truth, under row-level security. Always in the **shared** database, even for enterprise-tier companies, because billing is the operator's record, not the company's data ([src/db/billing.ts](src/db/billing.ts)) |
| Which company each Checkout session and subscription is for | The auth D1: `billing_checkouts` ([migration 0004](migrations/0004_billing_checkouts.sql)) | The Stripe webhook arrives with no company. It finds one here, from the server's own record of the session it created for a signed-in admin, never from the event's metadata, and then changes the plan only if that company's own Neon record of the session exists too. This is routing data read before any company is known, like the `tenants` catalog beside it. Neon's row-level security would hide it, and a `SECURITY DEFINER` lookup is exactly what [tests/rls.test.ts](tests/rls.test.ts) forbids |
| A copy of the plan, and this month's usage | The company's `CompanyUsage` Durable Object, named `org:<orgId>` ([src/billing/company-usage.ts](src/billing/company-usage.ts)) | Checks and counts in one step, one call at a time, so 20 calls at once can't pass a limit. Answers without waking Neon |

The copy is filled from Neon the first time a company is seen. After that, only the Stripe webhook changes it, pushing each new plan with the Stripe event's time as its version, so an older event can never overwrite a newer one.

## What happens on each tool call

[src/billing/enforce.ts](src/billing/enforce.ts) wraps every tool, after the scope guard and the rate limits:

1. It works out what the call uses ([src/billing/meters.ts](src/billing/meters.ts)). Nothing means a free tool, so the call runs straight away.
2. It asks the company's `CompanyUsage` object to check and count. If the plan would be exceeded, nothing is counted and the tool doesn't run. The answer says what failed, when usage resets, and how to upgrade (`change_plan`, or the `/plans` page).
3. If the object can't be reached, the call is refused (fail closed), as the per-user rate limits do.
4. The tool runs. If it fails, or only asks the user to confirm first, what was counted is given back. The confirmed retry is counted on its own.

**Large-share confirmation.** An action that uses 10% or more of any monthly allowance asks the user first, through the step 16 confirmation (a form, or the two-call fallback). The question states how much the action uses, for example "This uses 1 of the 10 sales reports in the Pro plan for December 2026 (9 left after it)". That covers a sales report on Free or Pro ([src/billing/share.ts](src/billing/share.ts)). The `bulk_import_orders` confirmation states its share too.

**Background work.** A queued import and a running report re-check the plan before each consequential step, as they re-check membership ([src/import/consumer.ts](src/import/consumer.ts), [src/reports/workflow.ts](src/reports/workflow.ts)). If the plan in force went down after the work started (a cancellation), the work stops with a clear reason.

## Tests

- [tests/unit/company-usage.test.ts](tests/unit/company-usage.test.ts): the counter itself (limits, 20 calls at once, the monthly reset, stale Stripe versions, cancellation, per-company separation).
- [tests/billing.test.ts](tests/billing.test.ts): the same rules through `/mcp`. It covers:
  - the limit message and link
  - `get_my_plan` still working once everything is used
  - 20 parallel calls
  - giving back failed calls
  - Free's missing import allowance
  - the large-share question
  - the member limit
  - per-company counting
  - a cancellation stopping a queued import and a waiting report
- [tests/stripe.test.ts](tests/stripe.test.ts): `change_plan` and the webhook, attacked, with Stripe's API faked at `fetch` ([tests/stripe-fake.ts](tests/stripe-fake.ts)) and events signed with the test secret. It covers:
  - a member refused before anything reaches Stripe
  - a company ID slipped into the arguments being ignored
  - forged, unsigned and altered events rejected
  - a session this server never created being ignored
  - the session recorded against the signed-in company in Neon and D1
  - metadata naming another company being ignored
  - a redelivered event changing nothing, even after a newer change
  - an older event arriving late being ignored
  - URL elicitation, where "I paid" changes nothing and the state is refused for another company
  - a paying company being sent to the portal

Test companies are put on Team by default (`connect()` in [tests/oauth.ts](tests/oauth.ts)), so the other suites aren't stopped by Free's limits. The billing tests choose their plan explicitly.

## Paying: Stripe, outside the chat (test mode only)

The card is only ever typed on Stripe's own pages. The server creates those pages and listens to Stripe's signed webhook. The Worker refuses any key that isn't a test-mode key (`sk_test_` or `rk_test_`), and the webhook refuses live-mode events.

| Piece | Where | What it does |
|---|---|---|
| Products and prices | [scripts/stripe-setup.ts](scripts/stripe-setup.ts) (`npm run stripe:setup`) | Creates Stockroom Pro ($29) and Team ($99) as monthly prices with the lookup keys `stockroom_pro_monthly` and `stockroom_team_monthly`, plus a customer portal that can switch between them or cancel. Safe to run again. The Worker finds prices by lookup key, so no price ID goes in config |
| `change_plan` | [src/tools/change-plan.ts](src/tools/change-plan.ts) | Admins only. With no subscription it creates a Checkout session on the server for the signed-in company. The session is recorded in Neon and in D1 **before** the link is shown, and expired if recording fails. A company that already pays gets the customer portal, never a second subscription. A client that declared URL elicitation gets the link as a URL-mode `input_required` with a sealed `requestState`, and its retry reports only what Stripe has confirmed. Any other client gets the link as text |
| The webhook, `POST /stripe/webhook` | [src/billing/webhook.ts](src/billing/webhook.ts) | Checks the signature on the raw body. Finds the company from the server's own records (never metadata or `client_reference_id`). Applies the change in one Neon transaction that stores the event ID (once only) and skips anything older than the change already applied (never backwards). Then pushes the plan into `CompanyUsage`, and answers 500 if that fails so Stripe retries |
| `/plans` and `/billing/done` | [src/billing/pages.ts](src/billing/pages.ts) | Static pages with no script and no form: what each plan includes, and "go back to your chat" after Stripe |

**Which events count.** These count: `checkout.session.completed` (the first payment) and `customer.subscription.created`, `.updated` and `.deleted`. Statuses map as follows: `active` and `trialing` are active, `past_due` is past due (calls still allowed while Stripe retries the card), and `canceled`, `unpaid` and `incomplete_expired` put the company back on Free. Everything else gets 200 and is ignored.

**Keys.** `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are Wrangler secrets (listed under `secrets.required` in [wrangler.jsonc](wrangler.jsonc)). Locally they go in `.dev.vars`; see [.dev.vars.example](.dev.vars.example).

### Setting it up

1. In the Stripe Dashboard, in **test mode**, copy the secret key (`sk_test_...`) into `.dev.vars` as `STRIPE_SECRET_KEY`.
2. Run `npm run stripe:setup`.
3. Locally, run `stripe listen --forward-to localhost:8787/stripe/webhook` (the Stripe CLI). Put the `whsec_...` it prints in `.dev.vars` as `STRIPE_WEBHOOK_SECRET`, then run `npm run dev`.
4. For a deployed Worker, add an endpoint in the Dashboard at `https://<worker>/stripe/webhook` for the four events above. Then set both secrets with `npx wrangler secret put STRIPE_SECRET_KEY --env production` (and `STRIPE_WEBHOOK_SECRET`, the endpoint's signing secret).
5. Test with card `4242 4242 4242 4242`, any future date and any CVC.

## The plan and usage widget

`get_my_plan` shows [widgets/plan-usage](widgets/plan-usage/PlanUsage.tsx): the plan, its status, one bar per monthly allowance with what's left, the reset date, and a **See the plans** button. The button asks the host to open `/plans` in the browser through `app.openLink`, the standard MCP Apps call. Following book lesson 20.15, it holds **no checkout and no plan logic**. Every number comes from the server, and upgrading stays `change_plan`'s job, on Stripe's page. The tool's result is checked against the same Zod schema the tool declares ([src/schemas/plan.ts](src/schemas/plan.ts)). If a call was refused, the widget shows the server's own message.

`change_plan`'s sealed `requestState` uses step 16's helper (`sealedStateCodec` in [src/confirm/confirmation.ts](src/confirm/confirmation.ts)) under its own purpose label, so a confirmation's state can never be replayed as a checkout state, or the other way round.
