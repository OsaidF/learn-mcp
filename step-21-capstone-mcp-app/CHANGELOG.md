# Changelog

What changed in each release of the Stockroom sales server, for the people who use it and the people who run it. Newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) as described in [RELEASE.md](RELEASE.md#1-version).

Each entry says what a **client** will notice (tools, widgets, sign-in) separately from what only **operators** see (environments, migrations, config). A line that needs action from someone (reconnect, run a migration, set a secret) starts with **Action:**.

## [Unreleased]

### Operators
- Fixed two CI test failures (tests only, no server change): the billing tests no longer try to delete `company_plans` rows, which migration 0006 forbids for every role, and the inventory tests give each write-heavy group its own staff and manager, so CI's fast local Postgres doesn't trip the 20-changes-a-minute write limit.
- **Action:** the `step-21-staging` secret `NEON_OWNER_URL` must point at the staging branch's owner URL (the same database as `NEON_CONNECTOR_URL`); the cross-tenant suite fails when they differ.

## [1.0.1] - 2026-12-11

### Clients
- No changes: same tools, widgets and skills as 1.0.0. No need to reconnect.

### Operators
- The release gate skips the tool-choice evals, with a warning on the run and before the production approval, when the Claude API is out of credits (`run-evals.ts` exits 3). Any other eval failure still blocks the release. Set the repository variable `EVALS_SKIP_WHEN_NO_CREDITS=false` to block on no credits too.
- Fixed: `deploy-production` failed at its first step when the evals had been skipped, because the warning step ran before the code was checked out. It now runs after checkout.
- First release through the CI pipeline (10% canary, then promotion).

## [1.0.0] - 2026-12-10

The first production release, built in step 18: the step 17 server, now running in separate dev, staging and production environments with a tested release path.

### Clients
- Same 29 tools, 4 widgets and 2 skills as step 17; no tool names, inputs or descriptions changed.
- **Action:** the production server is new (`learn-mcp-step-18`), so every client must connect again. Existing accounts and companies carry over.

### Operators
- Three environments (`ENVIRONMENTS.md`), each with its own Worker, secrets, auth D1, Neon branch, Hyperdrive, KV, queues, Workflow and Durable Object namespace.
- The queue handler routes batches by the end of the queue name (`src/queues.ts`), so the same code consumes every environment's queues.
- CI/CD (`CI-CD.md`): tests on every push; staging deploy on `main`; a release gate with the cross-tenant suite against staging and the tool-choice evals against the deployed staging server (blocks a pass-rate drop, `evals/baseline.json`); production behind an approval, as a 10% canary and then a second approval to promote.
- Releases by version (`scripts/release.ts`): upload, canary, promote, status and rollback.
- `scripts/smoke-check.ts` after every deploy.
- Migrations: none new (Neon up to 0017, auth D1 up to 0003).
- Released as a plain first deploy (no canary: there was no earlier production version to split with), Worker version `ec595f68`, tag `v1.0.0`.
- Known limit: production's enterprise retailer still uses step 16's retailer Hyperdrive, because the account is at its 10-config limit (`ENVIRONMENTS.md`).
