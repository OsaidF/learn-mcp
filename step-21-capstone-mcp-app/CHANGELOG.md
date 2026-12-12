# Changelog

What changed in each release of Stockroom Inventory (the step 21 capstone server), for the people who use it and the people who run it. Newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) as described in [RELEASE.md](RELEASE.md#1-version).

Each entry says what a **client** will notice (tools, widgets, sign-in) separately from what only **operators** see (environments, migrations, config). A line that needs action from someone (reconnect, run a migration, set a secret) starts with **Action:**.

## [Unreleased]

### Operators
- Stripe test-mode webhook endpoints created for staging and production (2026-12-12), and the customer portal configured, so a test checkout now moves a company's plan.
- The Harbor staging database's connector can log in, and the staging Hyperdrive for it points there (caching off).
- Fixed two CI test failures (tests only, no server change): the billing tests no longer try to delete `company_plans` rows, which migration 0006 forbids for every role, and the inventory tests give each write-heavy group its own staff and manager, so CI's fast local Postgres doesn't trip the 20-changes-a-minute write limit.
- **Action:** the `step-21-staging` secret `NEON_OWNER_URL` must point at the staging branch's owner URL (the same database as `NEON_CONNECTOR_URL`); the cross-tenant suite fails when they differ.

## [0.1.0] - 2026-12-11

The first release of Stockroom Inventory, Stockroom's second product: stock, suppliers and purchase orders for small distributors and retailers, used from Claude and ChatGPT. It is a new server built for the capstone, not an upgrade of the step 1 to 20 sales server.

### Clients
- **Action:** a new server. Connect it at `https://learn-mcp-step-21.osaidfarooqui99.workers.dev/mcp` (staging: `https://learn-mcp-step-21-staging.osaidfarooqui99.workers.dev/mcp`) and sign in. Accounts and companies are new too: sign-ins from the sales server don't carry over.
- 31 tools for stock, products, suppliers, purchase orders (draft, submit, approve, receive, cancel), the stock ledger, imports, alerts, the playbook, the company's members and settings, and the plan.
- 6 widgets: stock table, reorder form, PO card, KPI dashboard, import progress and plan usage.
- The `supplier-terms://` and `catalog://products` resources, the `weekly_stock_check` prompt, the shared `weekly-reorder-review` skill and each company's own playbook skill.
- Roles: owner, manager and staff. Approving orders, cancelling, archiving and large stock adjustments need a manager, and each asks you to type a confirmation word first.
- Plans: Free, Pro ($29) and Team ($99), with usage counted per company on every call and payment through Stripe's own checkout page (test mode).

### Operators
- Two environments, staging and production (`ENVIRONMENTS.md`), each with its own Worker, secrets, auth D1, KV, queues and dead-letter queues, Durable Objects, Neon branch and Hyperdrive.
- A new Neon project, `stockroom-inventory`, for the shared database, and `stockroom-inventory-harbor` for the enterprise company's own database, both with dev, staging and main branches.
- Migrations: Neon 0001 to 0008 (connector role, audit log, settings, playbook, events, billing, inventory, imports) on every branch of both projects; auth D1 0001 to 0004.
- Released as a plain first deploy with `npm run deploy:staging` and `npm run deploy:production` (no canary: there was no earlier version to split traffic with), each followed by the smoke check.
- CI/CD in `.github/workflows/step-21-ci-cd.yml`, using the GitHub environments `step-21-staging` and `step-21-production` (`CI-CD.md`). The release gate runs the cross-tenant and enterprise suites against staging, then the 25 tool-choice evals (`evals/baseline.json`), and skips the evals with a warning when the Claude API is out of credits.
- Eval companies, both "Stockroom Eval" with the Northwind sample: on staging (`npm run evals:setup`, reset with `npm run evals:reset`) and on production (`npm run evals:setup:production`).
