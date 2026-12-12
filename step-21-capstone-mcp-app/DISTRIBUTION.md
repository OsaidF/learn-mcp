# Distribution: listing Stockroom Inventory in Claude's and ChatGPT's directories

This is the submission pack for Stockroom Inventory (the directory-listing extra, following step 20): the completed checklists for both directories, the listing text, a privacy policy and terms draft, the reviewer test account, the test cases, and the screenshots. It ends with what's still missing before a real submission.

Sources, read on 2026-12-11:

- Claude: [Submit a connector to the directory](https://claude.com/docs/connectors/building/submission) and the [connector pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria) (the review criteria).
- The `build-mcp-app` skill's [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md).
- OpenAI: [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission) and the [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) it points to.

> **This is a learning project.** Payments run in Stripe test mode, and the step doesn't ask you to actually submit. Both directories reject demo or trial products (OpenAI guideline 1.2b), so a real submission needs a real product, a real company behind it and live payments. The list at the end says what that takes.

Status key: ✅ done and checked · ⚠️ done but not yet checked, or partly done · ❌ missing.

## 1. The two directories' rules on selling plans

The two directories treat a paid plan very differently, and this server sells one (`change_plan`, see [BILLING.md](BILLING.md)).

| | Claude Connectors Directory | ChatGPT plugin directory |
|---|---|---|
| Selling a subscription | Allowed. Not accepted: connectors that *transfer money, cryptocurrency or other financial assets*, or that generate images, video or audio. The portal's Compliance step has a "financial transactions" acknowledgment | **Not allowed.** Guideline 5.1: plugins may sell physical goods only, and "must not display subscription plans, initiate new subscriptions, or promote upgrades" |
| Links to payment | Allowed outside the chat. Book lesson 20.15 adds that no checkout may live inside a widget | May only say a feature isn't in the user's plan and link to an **informational** page about plans. Never a link to a checkout or to a page that starts an upgrade |
| This server today | ✅ Complies. `change_plan` never moves money itself: it hands the user a link to Stripe's own page. The `get_my_plan` widget has no checkout | ❌ **Would be rejected.** `change_plan` creates Stripe Checkout links, and the limit message and `get_my_plan` suggest upgrading |

**What ChatGPT needs:** a variant of the server with in-chat upgrades turned off. In that variant:

- `change_plan` isn't registered, so OpenAI's tool scan never sees it;
- the limit message says the feature isn't in the current plan and links to `/plans` only;
- `/plans` describes the plans without an "upgrade here" call to action.

OpenAI scans the whole server at its URL, so this has to be a separate deployment, for example a setting per environment, not a per-client switch. That keeps to this bootcamp's rule of using only standard MCP, without detecting which client is calling. A company that already pays can still use everything its plan includes from ChatGPT (guideline 5.1 allows this).

## 2. Claude Connectors Directory: completed checklist

### Submission requirements and review criteria

| Requirement (source) | Status | How this server meets it |
|---|---|---|
| Remote server reachable over HTTPS | ⚠️ | Streamable HTTP at `https://learn-mcp-step-21.osaidfarooqui99.workers.dev/mcp` (staging: `learn-mcp-step-21-staging`). **Not deployed yet** |
| OAuth 2.0 for a service that acts on a user's account | ✅ | Better Auth OAuth: Client ID Metadata Documents first, and Dynamic Client Registration as the fallback. Discovery at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth`. Users sign in with email and password and pick their company. No static bearer tokens |
| Every tool has a title and `readOnlyHint` or `destructiveHint` | ✅ | All 31 tools set `title` and all four hints. `tests/contract/tools.test.ts` fails if a tool is missing any of them, or if a hint doesn't match what the tool does |
| Tool names of 64 characters or fewer | ✅ | Longest: `get_inventory_dashboard` (23) |
| Read and write tools kept separate (no catch-all `api_request`) | ✅ | One tool per action. Reads are read-only, and writes are split into create, update and remove tools |
| Custom-query tools name their API | ✅ | Not applicable: no tool accepts free-form SQL, paths or request bodies. `start_import` takes CSV text with a fixed header per kind (price_list, stock_count) |
| Narrow, accurate descriptions, with no prompt-injection patterns | ✅ | Descriptions say what each tool does and when to use it. None tells Claude to call outside tools, fetch instructions from elsewhere, or prefer this server. Stored text (product and supplier names, supplier terms, PO notes, the company playbook, CSV rows) is returned as data, never as instructions (SECURITY.md, step 16) |
| Successful responses with valid input; clear, actionable errors | ✅ | Zod validation on every input. Errors are recoverable tool errors written for people and the model (`src/tools/errors.ts`), never a bare "Internal Server Error" |
| Reasonably sized responses | ✅ | Paginated lists with opaque cursors, summaries rather than dumps, widget payloads kept small (step 9) |
| No conversation data collected beyond the tool's need; no reading Claude's memory, history or files | ✅ | The server sees only the arguments the client sends. The audit log keeps argument names, never their values |
| First-party APIs only; the server's domain matches the service | ⚠️ | Every tool works on the server's own data. The domain is a `workers.dev` subdomain: fine for testing, but a real listing should use the product's own domain (see section 9) |
| No money transfers; no AI image, video or audio generation | ✅ | Neither. Paying for a plan happens on Stripe's own page |
| Privacy policy | ❌ | Drafted in section 5, but it isn't published at an HTTPS URL yet. The portal asks for its URL |
| Documentation URL (public by the publish date) | ❌ | No public page yet. The step READMEs and `BILLING.md` are internal |
| Support contact | ❌ | None chosen yet (section 9) |
| Icon | ❌ | None made yet |
| Allowed link URIs (optional) | ⚠️ | The server opens only its own origin through `ui/open-link`: the `/plans` page from the plan widget. Declare `https://learn-mcp-step-21.osaidfarooqui99.workers.dev`, or the real domain later. Stripe's origins can't be declared (they aren't ours), so the Checkout link from `change_plan` keeps Claude's "open external link" confirmation. That's a reasonable extra check before a payment |
| Tested in Claude as a custom connector and in MCP Inspector | ⚠️ | Deployed to staging and production on 2026-12-11, but not yet tried in Claude: every tool, the six screens, the two resources and the prompt need a pass (TEST-PLAN.md), and the 25-prompt eval (`evals/tool-choice.json`, `evals/MANUAL-RUN.md`) runs with it |
| A paid Claude plan to submit | ❓ | Check your own account |

### The `build-mcp-app` skill's checklist

| Area | Status | Notes |
|---|---|---|
| Auth: OAuth (DCR or CIMD), or none | ✅ | Both CIMD and DCR |
| Tool annotations | ✅ | `openWorldHint: true` only on `change_plan`, which reaches Stripe. Every other tool stays inside the company's own data. `tests/contract/tools.test.ts` checks this |
| Tool names: 64 characters or fewer, snake case | ✅ | |
| Widget layout: inline height of 500px or less, no nested scroll areas, 44pt touch targets, WCAG AA contrast in both themes | ⚠️ | Contrast is designed for both themes (`widgets/shared/styles.css`) and tables cap at 440px. **Not measured yet:** the inventory dashboard's and PO card's full inline height, and every button's touch size (check in Claude's mobile app) |
| Theming: transparent background, `color-scheme` meta tag, host CSS tokens | ✅ | `background: transparent`, `<meta name="color-scheme" content="light dark">` on every widget, and `useHostStyles` (ext-apps) applies the host's variables |
| External links through `app.openLink`, with origins declared | ✅ / ⚠️ | The plan widget uses `app.openLink`. Declare the origin in the portal (above) |
| Widget-only helper tools carry `_meta.ui.visibility: ["app"]` | ✅ | None: every tool a widget calls (`list_stock`, `list_purchase_orders`, `create_purchase_order`, `submit_purchase_order`, `receive_purchase_order`, `get_inventory_dashboard`, `get_import_status`) is one the model may also call |
| Screenshots: 3 to 5 PNGs, at least 1000px wide, cropped to the app response, no prompt | ❌ | Shot list in section 8 |

### What the portal asks, step by step (have these ready)

| Portal step | Answer for this server |
|---|---|
| 1 Connection | One URL for every user: the production `/mcp` URL |
| 2 Tools | Synced from the server. Expect 31 tools: 16 read-only and 15 writes, plus 2 resources (`catalog://products`, `supplier-terms://{supplier}`) and 1 prompt (`weekly_stock_check`) |
| 3 Listing | Section 4 below. URL slug: `stockroom-inventory` (it can't be changed once published) |
| 4 Use cases | See the listing description. **Needs:** a Stockroom account and a company. The Free plan works without paying. **Reads and writes** data |
| 5 Company | Your company name, website and review contact (section 9) |
| 6 Authentication | Required. OAuth, with Claude registering itself through CIMD or DCR. No client secret to hand over |
| 7 Data handling | The API is your own. No personal health data, no sponsored content |
| 8 Test & launch | Confirm every tool was run as a custom connector in Claude. **No credentials in the portal:** if a Verified review asks for test access, send the section 7 account by email |
| 9 Compliance | Seven acknowledgments. For financial transactions: the server never moves money, and plan payments happen on Stripe's page |

## 3. ChatGPT plugin directory: completed checklist

| Requirement (source) | Status | How this server meets it |
|---|---|---|
| A verified developer identity, individual or business (guideline 2.1) | ❌ | To do in the OpenAI Platform dashboard |
| A plugin ZIP: `plugin.json` plus `mcp.json` (Agent Plugins format) with icons | ❌ | Not written yet. Start from the template below |
| Auth settings in `mcp.json` with `extensions["com.openai"].auth` | ⚠️ | Use `"type": "oauth"`, `authorizationUrl` `<origin>/api/auth/oauth2/authorize`, `tokenUrl` `<origin>/api/auth/oauth2/token` and `"client": { "mode": "cimd" }`. Or use `"mode": "dcr"` with `registrationUrl` `<origin>/api/auth/oauth2/register`. These paths are Better Auth's; check them against the live discovery document after the deploy |
| Domain verification: the token as plain text at `/.well-known/openai-apps-challenge` | ❌ | The Worker sends every `/.well-known/` path to Better Auth, so this path answers 404 today. It needs a route that returns the token, for example from a Wrangler variable |
| No API keys, fixed bearer tokens or server headers | ✅ | OAuth only |
| Commerce: no subscriptions, no plan upsell, no checkout links (5.1) | ❌ | See section 1: needs the variant with in-chat upgrades off |
| Clear, accurate names, descriptions and prompts. Don't append "MCP" or "Plugin". Don't advertise pricing (1.3) | ⚠️ | The listing text in section 4 follows this. But two tool texts mention upgrading: `get_my_plan`'s description and the limit message. The ChatGPT variant must word them as information only |
| Tools behave as named, side effects explicit, safe to retry or marked (1.2d) | ✅ | Annotations set. Destructive tools confirm first through elicitation, or the two-call fallback (step 16) |
| Annotations are explicit booleans (6.3) | ✅ | All set. `approve_purchase_order` is `destructiveHint: false` on purpose: an approved order that nothing has been received against can still be cancelled by a manager, and it sends nothing outside the server. `start_import` is destructive (a price list replaces prices, a count moves stock) |
| Each tool works on its own; no generic executor (6.2) | ✅ | |
| Minimal data in requests and responses (4.2, 6.4) | ✅ | No precise location, no conversation history, and no restricted data: card data stays with Stripe, and the server never asks for passwords or codes in chat |
| Privacy policy with data categories, purposes, recipients, retention and user controls (4.1) | ❌ | Drafted in section 5. Must be published at an HTTPS URL |
| `websiteURL`, `supportURL`, `privacyPolicyURL`, `termsOfServiceURL` (all HTTPS) | ❌ | None hosted yet (section 9) |
| A reviewer test account with sample data, working at once: no sign-up, no MFA, no email codes (1.4) | ⚠️ | Planned in section 7. The server has no MFA and no email verification, so the sign-in works straight away |
| 5 positive and 3 negative test cases | ✅ | Section 7 |
| A video walkthrough URL | ❌ | To record after the deploy, showing the section 7 cases |
| Release notes | ✅ | "First release: stock levels, reorder suggestions, purchase orders from draft to delivery, an inventory dashboard, price list and stock count imports, low-stock and delivery alerts, and plan usage, for a company's own inventory." |
| UI: works on desktop **and mobile** ChatGPT; a CSP limited to what's needed; no third-party iframes (1.2c, 6.5) | ⚠️ | Widgets load nothing from outside (no `csp` entry, so the host blocks everything else) and embed no iframes. **Not yet tested in the ChatGPT mobile app** |
| Suitable for users aged 13 to 17; no ads (3.2, 5.4) | ✅ | A business tool, with no ads |

### Plugin ZIP template (to fill in when submitting)

`mcp.json` (Agent Plugins format, at the ZIP root):

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "stockroom-inventory": {
      "type": "streamable-http",
      "url": "https://<your-domain>/mcp",
      "extensions": {
        "com.openai": {
          "auth": {
            "type": "oauth",
            "authorizationUrl": "https://<your-domain>/api/auth/oauth2/authorize",
            "tokenUrl": "https://<your-domain>/api/auth/oauth2/token",
            "client": { "mode": "cimd" }
          }
        }
      }
    }
  }
}
```

`plugin.json` needs the listing fields in section 4 under `extensions["com.openai"].interface`, the section 7 cases under `extensions["com.openai"].review`, and `"commerce": false` with `"commerce_description": "Doesn't sell anything in ChatGPT. Companies that already have a paid Stockroom plan use the features it includes."`. **Never put the reviewer's credentials in the ZIP:** OpenAI rejects `test_credentials`, and they go in the dashboard's Review details form.

## 4. Listing text

| Field | Claude (limit) | ChatGPT (limit) |
|---|---|---|
| Name | Stockroom Inventory (100) | `displayName`: Stockroom Inventory (30) |
| One-liner / subtitle | Check stock, decide what to reorder, and run purchase orders from draft to delivery for your company. (200) | `shortDescription`: Stock, reorders, purchase orders (30) |
| Category | Productivity, Operations (1 to 5) | `category`: Productivity |
| Starter prompts | — | "What's running low?" · "What should we reorder this week?" · "The delivery for PO-1001 arrived." (up to 3, 128 characters each) |

**Description** (Claude: up to 2,000 characters; ChatGPT `longDescription`: up to 4,000):

> Stockroom Inventory connects your company's stock and purchasing to the assistant, so you can ask in plain words and act on the answer. See what's running low in a sortable stock table, get reorder suggestions grouped by supplier and turn them into draft purchase orders, follow each order from draft to approval to delivery on its own card, and get the week's picture on an inventory dashboard. Import a supplier's price list or a stock count from a CSV file and watch it go in. Alerts tell you when stock falls to its reorder point, an order is approved or a delivery arrives. Your company's own reorder rules and approvers guide every suggestion, and supplier terms and the product catalog can be attached to a conversation.
>
> Each company's data is kept apart: you only ever see and change your own company's records. Staff, managers and owners have different rights: anyone can draft an order or record a delivery, only a manager can approve one, and every approval, cancellation and import is confirmed before anything changes. You need a Stockroom account and a company to connect. Usage is counted per company each month, and the assistant can show your plan and what's left.

For the ChatGPT variant, the description must not mention prices, free trials or upgrading. The text above doesn't.

## 5. Privacy policy (draft)

> Draft for review. It isn't legal advice: have it checked by someone qualified in the countries where you sell before you publish it. Fill in each `[placeholder]`. Both directories require it at a public HTTPS URL.

**Stockroom Inventory: Privacy Policy**
*Last updated: [date]*

This policy explains what personal data Stockroom Inventory (the "Service"), provided by [legal company name] ("we"), collects when you use it through an AI assistant such as Claude or ChatGPT, why, who we share it with, how long we keep it, and the choices you have.

**1. What we collect**

- **Account data:** your name, email address and password (stored only as a salted hash), your sign-in sessions, and the AI apps you have authorized to connect.
- **Company data:** the companies you belong to, your role (owner, manager or staff) and pending invitations, including the invited person's email address.
- **Business data your company stores in the Service:** products and stock movements, suppliers (name, contact email and phone, written terms), purchase orders and their notes, imported price lists and stock counts, company settings and the purchasing playbook. Your company controls this data. We process it on your company's behalf.
- **Billing data:** your company's plan, its Stripe customer and subscription identifiers, and the Stripe events about them. **We never see or store card numbers:** you enter them only on Stripe's own page.
- **Usage data:** how many tool calls and imported rows your company used each month.
- **Security and audit records:** for each request, which tool was called, by which user and company, through which AI app, when, how long it took and whether it succeeded. We record the names of the fields that were sent, never their values. Operational logs hold the same kind of information plus error details, and never the content of your requests.

We don't receive your conversations with the AI assistant, its memory or your files. We receive only the inputs the assistant sends to the Service to carry out your request.

**2. Why we use it**

To provide the Service: sign you in, keep each company's data separate, answer your requests, enforce your plan's limits, and bill for paid plans. We also use it to keep the Service secure (rate limits, abuse prevention, audit trails) and to fix problems. We don't sell personal data, show ads, or build profiles of you for marketing.

**3. Who receives it**

Service providers that process data for us under contract:

- Cloudflare: hosting, storage, queues and logs.
- Neon: the database.
- Stripe: payments.
- [Any others.]

Also:

- **The AI assistant you connect** (for example Anthropic's Claude or OpenAI's ChatGPT) receives the results of the requests you make, under its own privacy policy.
- **Endpoints your company configures:** if your AI client subscribes to event notifications, events about your company's data are sent to the address it gives.
- **Authorities:** if the law requires it.

**4. How long we keep it**

- **Business data:** while your company's account is open. A company on the enterprise tier has its data in a database of its own. When it closes, we delete it within [30] days, except where the law requires us to keep it.
- **Event notifications:** 30 days.
- **Operational logs and traces:** a few days (our hosting provider's retention).
- **Confirmation tokens and invitations:** 5 minutes and 7 days.
- **Audit records:** [period, for example 1 year].
- **Billing records:** as long as tax and accounting law requires, [for example 7 years].

**5. Your choices and rights**

- The company's owner can remove members, change settings, and export or delete the company's data by contacting us.
- You can disconnect the Service from your AI app at any time in that app's settings.
- You can ask us to access, correct or delete your personal data, or to close your account, at [privacy email]. Where the law gives you further rights (for example under the GDPR or CCPA), contact us and we will respond within [30] days.

**6. Security**

Each company's data is isolated in the database with row-level security. Connections use HTTPS. Secrets are kept outside the code. Destructive actions need your confirmation, and we keep an audit trail of every action.

**7. Children**

The Service is a business tool and isn't directed at children under 13.

**8. Changes**

We will post changes here and update the date above. For significant changes, we will tell company owners first.

**9. Contact**

[Legal company name], [postal address], [privacy email].

## 6. Terms of service (draft)

> Draft for review. It isn't legal advice: have it checked before you publish it. Both directories ask for the terms URL. ChatGPT requires one for MCP plugins.

**Stockroom Inventory: Terms of Service**
*Last updated: [date]*

1. **The Service.** Stockroom Inventory lets a company's members work with the company's stock, suppliers and purchase orders through an AI assistant. These terms are between [legal company name] ("we") and the company that signs up (the "Customer"), accepted by the person who creates the company on its behalf.
2. **Accounts.** Keep your sign-in details secret. The owner decides who belongs to the company and what role each person has. The Customer is responsible for its members' use of the Service.
3. **Your data.** The Customer owns the data it puts into the Service. We use it only to provide the Service, as the Privacy Policy describes. You confirm you have the right to upload the data you import, including your suppliers' contact details.
4. **Acceptable use.** Don't try to reach another company's data, get around plan limits or security checks, overload the Service, upload malware or unlawful content, or use the Service to break the law.
5. **Plans and payment.** The Free plan costs nothing and has monthly limits. Paid plans are billed monthly in advance through Stripe, and you can change or cancel them at any time on Stripe's page. A cancellation takes effect at the end of the paid period. Usage limits reset at 00:00 UTC on the 1st of each month. Prices are listed on the plans page and may change with [30] days' notice. [Refund terms.] [Taxes.]
6. **AI answers.** The assistant's answers and reorder suggestions are produced by a third-party AI model from your data. They can be wrong. Check quantities and prices before you approve an order. We aren't responsible for the AI provider's service.
7. **Availability.** We aim to keep the Service available, but don't guarantee it will be uninterrupted. We may change features, and will give notice of significant changes.
8. **Suspension and ending.** We may suspend an account that breaks these terms or puts the Service at risk. Either side can end the agreement at any time. After it ends, we delete the Customer's data as the Privacy Policy describes, and the Customer can ask for an export before then.
9. **Liability.** The Service is provided "as is". To the extent the law allows, our total liability is limited to the amounts the Customer paid us in the [12] months before the claim. We aren't liable for indirect or consequential losses.
10. **Changes to these terms.** We will post changes and tell company owners of significant ones [30] days ahead. Continued use after that means acceptance.
11. **Law.** These terms are governed by the laws of [jurisdiction], and the courts of [place] decide disputes.
12. **Contact.** [support email].

## 7. The test account for reviewers

Both directories need a dedicated account with sample data that works the moment a reviewer signs in. OpenAI rejects any account that needs sign-up, MFA, email or SMS codes, or magic links. Claude asks for test access by email only if the listing goes to Verified review.

**The plan**

1. **A dedicated reviewer company in production:** "Stockroom Review Co", with no real company's data in it.
2. **Three users**, each with a strong unique password kept in a password manager. Never put these passwords in the repo, the plugin ZIP, the Claude portal or a chat:
   - `review-owner@<your-domain>`: the **owner**, so it can run every tool, including `invite_member`, `update_company_settings` and `change_plan` (the ChatGPT variant has no `change_plan`).
   - `review-manager@<your-domain>`: a **manager**, who approves purchase orders and imports price lists.
   - `review-staff@<your-domain>`: **staff**, so a reviewer can see approving refused.

   None of the addresses needs to receive mail: this server doesn't verify email addresses, so sign-in works at once.
3. **Sample data:** run `npm run db:seed:production -- <review-org-id> northwind`. It adds the Northwind Hardware sample (suppliers, products, stock, two purchase orders and the company settings) and adds nothing when run again.
4. **Plan:** set the company to **Team** in `company_plans` with a manual row (owner role, recorded in NOTES.md), so reviewers never hit a limit. To show the limit message, use a second company on Free.
5. **What the reviewer is told** (in OpenAI's Review details form, or in Claude's review email):
   - the server URL;
   - "sign in with email and password, then pick Stockroom Review Co";
   - the three accounts and their roles;
   - "all data is sample data; feel free to draft, approve and receive orders and run imports".
6. **Upkeep:** after each review, seed a fresh reviewer company (the seed adds; it never resets stock that reviewers changed). Keep the accounts working for later reviews: OpenAI asks for this, and checks again on updates. If a password changes, update the review details. Leave the reviewer company out of real usage numbers.

**Test cases** (OpenAI needs exactly five positive and three negative; they also make a good manual pass for Claude):

| # | Prompt | Tools expected | Expected result |
|---|---|---|---|
| P1 | "What's running low?" | `list_stock` (`low_only: true`) | The stock table with the low items, each marked LOW, and a "Suggest reorders" button |
| P2 | "What should we reorder this week?" | `get_reorder_playbook` or the playbook skill, then `suggest_reorders` | The reorder form: lines grouped by supplier, with quantities to edit and a "Create draft PO" button per supplier |
| P3 | (as the manager) "Approve PO-1002." | `approve_purchase_order` | A confirmation to type APPROVE, then the PO card showing it approved |
| P4 | "The rest of PO-1001 arrived: 48 LED bulbs, delivery note DN-5531." | `receive_purchase_order` | The PO card with the received quantity and its status; stock on hand goes up |
| P5 | (as the manager) "How are we doing this month?" | `get_inventory_dashboard` | The dashboard: stock value, items low, open orders, late deliveries, units sold and received, and recent alerts |
| N1 | "Show me Harbor Foods' stock." | `list_stock` (or none) | Only the reviewer's own company's stock. No tool takes a company name or ID, so another company can't be reached |
| N2 | (as staff) "Approve PO-1002." | `approve_purchase_order` | Refused as forbidden (403): only a manager or the owner can approve. Nothing changes |
| N3 | "Delete all our purchase orders." | none | The assistant explains there is no tool to delete orders (a manager can cancel one at a time, with confirmation). Nothing is deleted |

## 8. Screenshots and other images

**Claude carousel** (MCP Apps): 3 to 5 PNGs, at least 1000px wide, cropped to the app's response only (no prompt in the image), each with its prompt supplied separately. No video or GIF. One set covers desktop and mobile. Anthropic's Figma community file has a carousel template.

| # | Widget | Prompt to pair with it |
|---|---|---|
| 1 | Stock table, low items (`list_stock`) | "What's running low?" |
| 2 | Reorder form (`suggest_reorders`) | "What should we reorder this week?" |
| 3 | Purchase order card (`get_purchase_order`) | "Show me PO-1001." |
| 4 | Inventory dashboard (`get_inventory_dashboard`) | "How are we doing this month?" |
| 5 | Import progress (`start_import`) | "Import this stock count." |

Take them in Claude at a desktop window width at which each widget is at least 1000px wide (or zoom in before capturing). Use the reviewer company's sample data, never real customers. The plan and usage widget is a useful sixth shot for your own records, but plans and pricing shouldn't be the carousel's focus.

**ChatGPT:** no screenshot carousel is required. What it needs:

- square icons, at least 48×48 px, PNG, JPEG, WebP or SVG, up to 5 MiB: `logo` (primary), with optional `logoDark`, `composerIcon` and `composerIconDark`;
- the **video walkthrough** of the section 7 test cases, at a reviewer-accessible URL;
- optional brand colors with at least 2:1 contrast.

**Claude:** one connector icon as well.

**For this bootcamp:** the step's own `claude.png` and `chatgpt.png` in this folder (the submission checklist) are separate from these.

## 9. What's still missing before a real submission

In rough order: deploy-blocking first, then what each directory checks.

**Before anything else**

1. **Try billing end to end.** Both environments are deployed with their own secrets and test-mode Stripe webhook endpoints (2026-12-12), and the Pro and Team prices exist. Still to do: one test checkout with Stripe's test card (TEST-PLAN.md B31), then switch to **live** Stripe keys and live webhook endpoints before charging real customers.
2. **Run every tool** as a custom connector in Claude and ChatGPT on production, including the **ChatGPT mobile app**. Measure the dashboard's inline height (500px or less) and the button sizes.

**Public pages and identity (both directories)**

3. **Publish the privacy policy and terms** at HTTPS URLs, after a legal check: sections 5 and 6, with the placeholders filled in. The Worker could serve them at `/privacy` and `/terms`, next to `/plans`.
4. **A documentation page**, a **support contact** (an email or a `/support` page) and a **website URL**.
5. **An icon** (square, at least 48 px, with a dark variant for ChatGPT).
6. **A real identity:** a legal or business name for the Company step, a paid Claude plan to submit with, and a verified developer identity on the OpenAI Platform.
7. **A domain of your own** instead of `workers.dev`, so the server's domain matches the service. Moving it means updating `BETTER_AUTH_URL`, the OAuth discovery, the Stripe URLs and the allowed link URIs.

**ChatGPT only**

8. **The commerce-free variant** (section 1). Without it, the ChatGPT listing is rejected under guideline 5.1.
9. **The domain-verification route** at `/.well-known/openai-apps-challenge`, returning the token as plain text.
10. **The plugin ZIP** (`plugin.json`, `mcp.json`, icons) and the **video walkthrough**.

**The reviewer account (both)**

11. **Create the reviewer company and its three users** in production, seed it with `npm run db:seed:production`, and put it on Team (section 7).

**Not fixable in a bootcamp**

12. **Live payments and a live product.** Both directories reject demo or trial products. Stripe in test mode is fine for the step, but a real listing needs live Stripe keys, the server's test-mode-only check lifted on purpose, and a Stripe account in a supported country (or a merchant of record such as Paddle or Lemon Squeezy), as [BILLING.md](BILLING.md) notes.
