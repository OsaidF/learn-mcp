# Step 18 notes: Deploy and test

Live server: https://learn-mcp-step-18.osaidfarooqui2016.workers.dev/mcp

Staging server: https://learn-mcp-step-18-staging.osaidfarooqui2016.workers.dev/mcp

Step 18 starts from step 17's server with no new tools. It adds what a paying client needs before relying on the server: separate environments, a pipeline that tests before it deploys, versioned releases with rollback, and a manual test plan for every client.

## Environments

| | dev | staging | production |
|---|---|---|---|
| Worker | `learn-mcp-step-18-dev` (local only) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Neon branch (learn-mcp-3) | `step-18-dev` | `step-18-staging` | `step-18` |
| Who's in it | demo company | demo and eval companies | real companies |

Each environment has its own secrets, auth D1, Hyperdrive, KV, queues, Workflow and Durable Object namespace. See [ENVIRONMENTS.md](ENVIRONMENTS.md).

## What was built

- **Environments** in `wrangler.jsonc`, with `deploy:staging` and `deploy:production` scripts. There is no plain `deploy`. ([ENVIRONMENTS.md](ENVIRONMENTS.md))
- **CI/CD**: tests, then staging, then a release gate (the cross-tenant suite against staging and the evals against the deployed staging server), then an approved 10% canary, then an approved promotion to 100%. ([CI-CD.md](CI-CD.md))
- **Releases**: version 1.0.0, a changelog, a canary, rollback, and what to watch after each release. ([RELEASE.md](RELEASE.md), [CHANGELOG.md](CHANGELOG.md))
- **Cross-client test plan**: every tool, widget and safety check, in claude.ai, Claude Desktop and ChatGPT. ([TEST-PLAN.md](TEST-PLAN.md))

## Verified so far

- `npm test` passes against `step-18-dev`: 47 files, 612 tests, including the cross-tenant suite. Production's row counts were the same before and after the run.
- Staging is deployed and passes `npm run smoke:staging`.
- The release gate's cross-tenant command passes against dev: 86 tests, reported as run, not skipped.
- Production deployed on 2026-12-10 (UTC) as v1.0.0 (version `ec595f68`), with its own secrets. It passes `npm run smoke:production`, and it is the only consumer of its two queues.
- Practice rollback on staging: v1.0.0 on a 10% canary, promoted, rolled back in about 26 seconds, then rolled forward. It's recorded in RELEASE.md.

## Still to do

- [x] Workers AI token for the second Cloudflare account added; policies (3 documents, 18 passages) and 16 product descriptions loaded into the staging eval company.
- [ ] Set up the GitHub environments and secrets for CI ([CI-CD.md](CI-CD.md)).
- [x] Ran [TEST-PLAN.md](TEST-PLAN.md) in claude.ai, Claude Desktop and ChatGPT: every check passed. Screenshots: `claude.png`, `chatgpt.png` (production), plus `claude-staging-server.png` and `staging-checklist-1.png` to `-5.png` (staging).
- [ ] Production's enterprise retailer still uses step 16's retailer Hyperdrive, because the account is at its 10-config limit.

## Cross-client test results

| Client | A (5) | B (31) | C (7) | D (8) |
|---|---|---|---|---|
| claude.ai | 5/5 | 31/31 | 7/7 | 8/8 |
| Claude Desktop | 5/5 | 31/31 | 7/7 | 8/8 |
| ChatGPT | 5/5 | 31/31 | 7/7 | 8/8 |

## Project defence

Video link:
