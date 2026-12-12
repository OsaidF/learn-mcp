# CI/CD: test, stage, release

The pipeline is `.github/workflows/step-21-ci-cd.yml` at the root of the repo. It runs on every push and pull request that touches `step-21-capstone-mcp-app/`. The environments it deploys to are described in [ENVIRONMENTS.md](ENVIRONMENTS.md).

```
push / PR ──> tests ──(main only)──> deploy-staging ──> release-gate
   ──(your approval)──> deploy-production (10% canary) ──(your approval)──> promote-production (100%)
```

| Job | When | What it does | Stops the release if |
|---|---|---|---|
| `tests` | every push and PR | Type-check, unit and widget tests, then integration tests (including the cross-tenant suite) against a throwaway Postgres in the runner, with a shared database and a dedicated one for Harbor (`scripts/ci-databases.ts`). Needs no secrets. | any test fails, or the cross-tenant suite was skipped |
| `deploy-staging` | push to `main`, tests green | Migrates the staging Neon databases (shared and Harbor's dedicated one) and the staging auth D1, deploys `learn-mcp-step-21-staging`, then runs `scripts/smoke-check.ts` | a migration fails or the smoke check fails |
| `release-gate` | staging deployed | Runs the cross-tenant and enterprise suites against the **staging databases**, resets the eval company to the Northwind sample, then runs the 25 tool-choice evals (`evals/tool-choice.json`) against the **deployed staging server** through the Claude API | isolation fails, or fewer eval cases pass than `evals/baseline.json` (or the pass mark). **Out of Claude credits** skips the evals with a warning instead (see below) |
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

In **Settings → Environments**, create two environments **just for this step**. GitHub environments belong to the whole repository, and step 18's workflow already uses `staging` and `production` with the same secret names, so sharing them would point one step's pipeline at the other step's databases and URLs.

- `step-21-staging`: no protection rules.
- `step-21-production`: tick **Required reviewers** and add yourself. Under **Deployment branches and tags**, choose **Selected branches** and allow `main` only.

### 2. Repository secrets

These go under **Settings → Secrets and variables → Actions → Repository secrets**.

| Secret | Where to get it |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare dashboard → **My Profile → API Tokens → Create Token**. Start from **Edit Cloudflare Workers**, add **D1: Edit**, **Queues: Edit** and **Hyperdrive: Edit**, and limit it to the account step 21 runs on (`fd149a21…`). Use a token made only for CI. |
| `CLOUDFLARE_ACCOUNT_ID` | **Workers & Pages → Account details**: the account step 21 deploys to |
| `ANTHROPIC_API_KEY` | Claude Console → **API keys**. Give it a spend limit; each eval run costs a little. |

### 3. Environment secrets and variables

Use the **same secret names** in both environments. Each job reads the environment it runs in.

| Name | Type | `step-21-staging` | `step-21-production` |
|---|---|---|---|
| `SERVER_URL` | variable | `https://learn-mcp-step-21-staging.osaidfarooqui99.workers.dev` | `https://learn-mcp-step-21.osaidfarooqui99.workers.dev` |
| `NEON_OWNER_URL` | secret | `MIGRATION_DATABASE_URL` from `.env.staging` | `MIGRATION_DATABASE_URL` from `.env.production` |
| `HARBOR_OWNER_URL` | secret | `TENANT_DB_HARBOR_MIGRATION_URL` from `.env.staging` | `TENANT_DB_HARBOR_MIGRATION_URL` from `.env.production` |
| `NEON_CONNECTOR_URL` | secret | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env.staging` | not needed |
| `HARBOR_CONNECTOR_URL` | secret | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_HARBOR` from `.env.staging` | not needed |
| `EVAL_ORG_ID`, `EVAL_MANAGER_EMAIL`, `EVAL_MANAGER_PASSWORD`, `EVAL_STAFF_EMAIL`, `EVAL_STAFF_PASSWORD` | secrets | from `.env.evals` after step 4 below | not needed |

The two connector URLs are the `stockroom_app` logins the release gate uses to run the cross-tenant and enterprise suites against staging. Harbor's was created on 2026-12-12 (`db:connector-login` on Harbor's staging branch, with its staging Hyperdrive updated straight after). If either password is ever rotated (SECURITY.md, section 8), update its line in `.env.staging` and this secret too.

Copy each value from the git-ignored files on your machine into GitHub's form, one at a time. Never paste them into a chat, an issue or a commit. The production owner URLs live only in the `step-21-production` environment, which only the approved job can read.

### 4. Before the first run

1. **Staging eval accounts.** Run `npm run evals:setup` once. It signs up an owner, a manager and a staff test account on the staging server, makes them the "Stockroom Eval" company, seeds the Northwind sample into it, and writes `.env.evals`. Copy `EVAL_ORG_ID` and the four `EVAL_MANAGER_*` and `EVAL_STAFF_*` values into the `step-21-staging` environment (the owner's stay on your machine). **Done on 2026-12-11** (eval company `szkQjRymwRg1u6TUHnO6KV0yZHQr8ERu`).
2. **The first deploy of each environment is by hand**, because it sets that environment's own secrets (see [ENVIRONMENTS.md](ENVIRONMENTS.md#secrets)). A canary needs an old version to split with, so CI's version-based releases start from the second one. CI never sets Worker secrets; they stay on the Worker between deploys. **Done on 2026-12-11**: both `learn-mcp-step-21-staging` and `learn-mcp-step-21` are deployed with their own secrets, queues and migrations, and pass the smoke check.
3. **Turn the pipeline on.** Push to `main`, open the run under **Actions**, and approve `deploy-production` when the gate is green.

## Running the same checks by hand

| Check | Command |
|---|---|
| Smoke-check a deployed environment | `npm run smoke:staging`, `npm run smoke:production` |
| Evals against staging | `npm run evals:reset`, then `npm run evals` (reads `.env.evals`; needs `ANTHROPIC_API_KEY` in `.dev.vars` or your environment) |
| The same 25 prompts by hand in claude.ai, Claude Desktop and ChatGPT | [evals/MANUAL-RUN.md](evals/MANUAL-RUN.md) |
| Release status, canary, promote, roll back | `npm run release -- production status` (and `canary 10`, `promote`, `rollback`): see [RELEASE.md](RELEASE.md) |
