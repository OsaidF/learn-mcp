# CI/CD: test, stage, release

The pipeline is `.github/workflows/step-18-ci-cd.yml` at the root of the repo. It runs on every push and pull request that touches `step-18-deploy-and-test/`. The environments it deploys to are described in [ENVIRONMENTS.md](ENVIRONMENTS.md).

```
push / PR ──> tests ──(main only)──> deploy-staging ──> release-gate
   ──(your approval)──> deploy-production (10% canary) ──(your approval)──> promote-production (100%)
```

| Job | When | What it does | Stops the release if |
|---|---|---|---|
| `tests` | every push and PR | Type-check, unit and widget tests, then integration tests (including the cross-tenant suite) against a throwaway Postgres in the runner. Needs no secrets, the same as step 17. | any test fails, or the cross-tenant suite was skipped |
| `deploy-staging` | push to `main`, tests green | Migrates the staging Neon databases (shared and retailer) and the staging auth D1, deploys `learn-mcp-step-18-staging`, then runs `scripts/smoke-check.ts` | a migration fails or the smoke check fails |
| `release-gate` | staging deployed | Runs the cross-tenant suite against the **staging databases**, then the tool-choice evals against the **deployed staging server** through the Claude API | isolation fails, or fewer eval cases pass than `evals/baseline.json` (or the pass mark). **Out of Claude credits** skips the evals with a warning instead (see below) |
| `deploy-production` | gate green **and approved by you** | Migrates the production databases and auth D1, uploads version `v<package.json version>`, sends it **10%** of requests (a canary), then runs the smoke check | a migration fails, the version tag already exists (bump the version), or the smoke check fails |
| `promote-production` | **approved by you again**, after watching the canary ([RELEASE.md](RELEASE.md#6-what-to-watch-after-each-release)) | Sends 100% to the new version, then runs the smoke check | the smoke check fails. If the canary looks wrong, don't approve: run `npm run release -- production rollback` |

**Approval.** GitHub pauses `deploy-production`, and then `promote-production`, until a required reviewer approves each one under the run's **Review deployments** button. These are the two places a person decides whether a release goes out: first to a few users, then to everyone.

**The eval gate blocks a drop, not just a fail.** `scripts/run-evals.ts` needs at least `max(pass_mark, baseline.passed)` cases to pass. After a better run that you've checked, raise `passed` in `evals/baseline.json` in its own commit. Never lower it to get a release through.

**Out of Claude credits.** If the Claude API refuses the evals because the credit balance is too low, `scripts/run-evals.ts` exits with code 3 ("nothing was scored"), and the gate **skips** the evals instead of failing:
- The run shows a warning, *Evals skipped: no Claude credits*, and so does `deploy-production`, so you see it before you approve.
- Only an empty balance skips. A rejected key, a pass-rate drop or any other error still blocks the release, and the cross-tenant suite never skips.
- A skipped release has **not** been checked for tool-choice regressions. Watch tool choice during the canary, and run `npm run evals` against staging once credits are back.
- To make no-credits block the release again, add the repository variable `EVALS_SKIP_WHEN_NO_CREDITS` = `false` (**Settings → Secrets and variables → Actions → Variables**).

**Migrations run before deploys.** Every migration is additive, so the running version keeps working until the new one replaces it. A migration that drops or renames something needs two releases: the code stops using it first, and the drop comes later.

## One-time setup in your fork (on github.com)

### 1. Environments

In **Settings → Environments**, create two environments:

- `staging`: no protection rules.
- `production`: tick **Required reviewers** and add yourself. Under **Deployment branches and tags**, choose **Selected branches** and allow `main` only.

### 2. Repository secrets

These go under **Settings → Secrets and variables → Actions → Repository secrets**.

| Secret | Where to get it |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare dashboard → **My Profile → API Tokens → Create Token**. Start from **Edit Cloudflare Workers**, add **D1: Edit**, **Queues: Edit** and **Hyperdrive: Edit**, and limit it to the account step 18 runs on. Use a token made only for CI. |
| `CLOUDFLARE_ACCOUNT_ID` | **Workers & Pages → Account details**: the account step 18 deploys to |
| `ANTHROPIC_API_KEY` | Claude Console → **API keys**. Give it a spend limit; each eval run costs a little. |

### 3. Environment secrets and variables

Use the **same names** in both environments. Each job reads the environment it runs in.

| Name | Type | staging | production |
|---|---|---|---|
| `SERVER_URL` | variable | `https://learn-mcp-step-18-staging.<subdomain>.workers.dev` | `https://learn-mcp-step-18.<subdomain>.workers.dev` |
| `NEON_OWNER_URL` | secret | `MIGRATION_DATABASE_URL` from `.env.staging` | `MIGRATION_DATABASE_URL` from `.env.production` |
| `RETAILER_OWNER_URL` | secret | `TENANT_DB_RETAILER_MIGRATION_URL` from `.env.staging` | `TENANT_DB_RETAILER_MIGRATION_URL` from `.env.production` |
| `NEON_CONNECTOR_URL` | secret | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env.staging` | not needed |
| `RETAILER_CONNECTOR_URL` | secret | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_RETAILER` from `.env.staging` | not needed |
| `EVAL_ORG_ID`, `EVAL_MANAGER_EMAIL`, `EVAL_MANAGER_PASSWORD`, `EVAL_STAFF_EMAIL`, `EVAL_STAFF_PASSWORD` | secrets | from `.env.evals` after step 4 below | not needed |

Copy each value from the git-ignored files on your machine into GitHub's form, one at a time. Never paste them into a chat, an issue or a commit. The production owner URLs live only in the `production` environment, which only the approved job can read.

### 4. Before the first run

1. **Staging eval accounts.** Run `npm run evals:setup` once. It signs up two test accounts on the staging server and creates the "Stockroom Eval" company from `demo-company`, then writes `.env.evals`. Copy its five `EVAL_*` values into the `staging` environment.
2. **The first production deploy is by hand.** It sets production's own `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` (see [ENVIRONMENTS.md](ENVIRONMENTS.md#secrets)): `npm run deploy:production -- --secrets-file <file>`. A canary needs an old version to split with, so CI's version-based releases start from the second one. CI never sets Worker secrets; they stay on the Worker between deploys.
3. **Turn the pipeline on.** Push to `main`, open the run under **Actions**, and approve `deploy-production` when the gate is green.

## Running the same checks by hand

| Check | Command |
|---|---|
| Smoke-check a deployed environment | `npm run smoke:staging`, `npm run smoke:production` |
| Evals against staging | `npm run evals` (reads `.env.evals`) |
| Release status, canary, promote, roll back | `npm run release -- production status` (and `canary 10`, `promote`, `rollback`): see [RELEASE.md](RELEASE.md) |
