# Step 20 notes: Billing and distribution

Live server: https://learn-mcp-step-20.osaidfarooqui99.workers.dev/mcp

Step 20 starts from step 19's server and turns it into something that can be sold: three plans with monthly limits, a plan check on every tool call, payment through Stripe (test mode) outside the chat, and the materials for listing the server in Claude's and ChatGPT's directories. The billing design is in [BILLING.md](BILLING.md), and the directory pack is in [DISTRIBUTION.md](DISTRIBUTION.md).

## Where it runs

| | |
| --- | --- |
| Worker | `learn-mcp-step-20` (production only, like step 19) |
| Cloudflare account | the third account, the same as step 19 |
| Neon branch | `step-20` (learn-mcp-3), created from `step-19`. Tests run on `step-20-dev` |
| Auth database | `learn-mcp-step-20-auth` (D1), copied from step 19's |
| Stripe | test mode only: the server refuses any key that isn't `sk_test_` or `rk_test_` |

## What was built

- **Three plans** (Free, Pro at $29/month, Team at $99/month), with monthly limits on tool calls, searches, sales reports and imported order rows, plus a member limit. The limits are set so that one company using its whole plan can't cost more than it pays (the cost table is in BILLING.md).
- **A plan check on every tool call.** A wrapper around every tool counts usage in a `CompanyUsage` Durable Object named `org:<orgId>`. The object checks and counts in one step, one call at a time, so 20 calls at once can't go past a limit.
  - **Refused calls:** a call over the limit is refused with a clear message: what ran out, when it resets, and a link to `/plans`.
  - **Failed calls:** a call that fails is given back.
  - **Always free:** `whoami`, `list_my_companies`, `get_my_plan` and `change_plan` never count.
- **`get_my_plan`** and a **plan and usage widget**: bars per allowance, the reset date, and a button that opens the plans page outside the chat. No checkout inside the widget.
- **`change_plan`** (admins only).
  - **No subscription yet:** it creates a Stripe Checkout session on the server for the signed-in company, recorded in Neon and in D1 before the link is shown.
  - **Already paying:** it opens Stripe's billing portal instead, so a company never gets a second subscription.
  - **How the link reaches the user:** as a URL-mode elicitation where the client supports it, with a plain link as the fallback. The plan changes only when Stripe's webhook says so.
- **The Stripe webhook** (`POST /stripe/webhook`).
  - It checks Stripe's signature.
  - It finds the company from the server's own record of the checkout, never from the event's metadata.
  - It applies each event once, and ignores an event older than the change already applied.
  - It then updates the company's plan in Neon and in its Durable Object.
- **Large-share confirmation.** An action that uses 10% or more of a monthly allowance (for example a sales report on Free or Pro) asks the user first and says how much it uses.
- **Cancellation during background work.** A queued import or a running report stops at its next check if the company's plan went down after it started.
- **Pages:** `/plans` (what each plan includes) and `/billing/done` (where Stripe sends the user back). Neither has any script or form.
- **[DISTRIBUTION.md](DISTRIBUTION.md):**
  - the completed checklists for Claude's Connectors Directory and ChatGPT's plugin directory;
  - the listing text;
  - privacy policy and terms drafts;
  - a test account plan for reviewers, with test cases;
  - the screenshots each directory needs;
  - what's still missing before a real submission.

  The main finding: ChatGPT's plugin directory doesn't allow selling subscriptions in the chat, so a ChatGPT listing would need a version of the server without `change_plan`.

## Verified so far

- **The full test suite:** 711 of 712 tests passed. The one failure was a check in the cross-tenant suite, not a leak. After that check was fixed, the cross-tenant suite passed (42 of 42).
- **The billing tests:** 23 passed. They include these attacks:
  - a member trying to upgrade;
  - a webhook naming another company in its metadata;
  - the same event delivered twice;
  - an old event arriving late;
  - 20 calls at once at the limit;
  - a cancellation during a queued import and a waiting report.
- **Later changes:** after the plan widget and the shared sealing helper were added, the widget tests (51) and the affected integration suites passed. The full suite hasn't been rerun since.
- **The deploy.**
  - The billing migrations are applied to production: 0018 on Neon `step-20` and 0004 on D1.
  - `npm run smoke:production` passes.
  - The webhook rejects unsigned and forged events.
- **Stripe test mode is set up:** the Pro and Team prices, the customer portal and the webhook destination, with all five events.
- **Not yet done:** a test-mode purchase in Claude and in ChatGPT: hit a limit, upgrade with card 4242 4242 4242 4242, then check `get_my_plan`. The screenshots (`claude.png` and `chatgpt.png`) come from that run.
