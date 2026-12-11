# Release checklist

How a change gets from `main` to Stockroom's companies without surprising them. Copy the checklist into the release's pull request, or into `NOTES.md`, and tick it as you go. The environments are described in [ENVIRONMENTS.md](ENVIRONMENTS.md), the pipeline in [CI-CD.md](CI-CD.md), and the manual tests in [TEST-PLAN.md](TEST-PLAN.md).

```
version + changelog ──> merge to main ──> CI: tests ──> staging ──> release gate
   ──(approve)──> production canary 10% ──watch 15 min──(approve)──> 100% ──watch 24 h
                                │                                         │
                                └──────────── rollback (one command) ─────┘
```

## 1. Version

The server's version is `version` in `package.json`, using [Semantic Versioning](https://semver.org/). For an MCP server, the "API" is what a client and a model rely on: the tool names, input and output schemas, descriptions, widgets, skills and the sign-in.

| Bump | When | Examples |
|---|---|---|
| **MAJOR** (2.0.0) | A client or a saved prompt breaks, or everyone must reconnect | a tool removed or renamed; a required input added; an output field removed; the server URL, scopes or `BETTER_AUTH_SECRET` changed |
| **MINOR** (1.1.0) | Something new, and nothing old breaks | a new tool, widget, skill or optional input; a new enterprise tenant database |
| **PATCH** (1.0.1) | Fixes only | a bug fix; a clearer description; a performance change |

A changed tool **description** is at least a PATCH and always needs the evals, because it changes what the model does.

Each release gets three labels, all the same version:

| Where | Label | Made by |
|---|---|---|
| `package.json` | `"version": "1.1.0"` | you, in the release's commit |
| Cloudflare | Worker version tag `v1.1.0` | `npm run release -- <env> upload`, which reads `package.json` and refuses a tag that already exists |
| Git | tag `step-18-v1.1.0` on the released commit | you, in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, **Push origin** |

## 2. Before merging

- [ ] **Version.** `version` is bumped in `package.json`, the right part for the change (section 1).
- [ ] **Changelog.** `CHANGELOG.md` has a new entry: move **Unreleased** under `## [x.y.z] - date`, with **Clients** and **Operators** parts. Anything someone must do starts with **Action:**.
- [ ] **Migrations are additive.** They add columns, tables or policies, and never drop, rename or tighten. The old version must keep working on the new schema, through a canary and after a rollback. A drop waits for a later release, once no live version uses the thing being dropped.
- [ ] **Tools.** If a tool changed, the `tools/list` snapshot is updated (`npx vitest run --project integration -u`) and the diff is read line by line.
- [ ] **Locally.** `npm run typecheck` and `npm test` pass.
- [ ] **Not a version-only change?** A version can't carry a change to the cron triggers, routes or custom domain, or a new Durable Object class (`exports`). For those, release with `npm run deploy:production` at 100% and say so in the changelog. Skip the canary in section 4.

## 3. Staging (automatic after merge)

- [ ] CI's `tests` job is green, including the "cross-tenant suite ran" step.
- [ ] `deploy-staging` is green: migrations, deploy, smoke check.
- [ ] `release-gate` is green: the cross-tenant suite against staging, and the evals at or above `evals/baseline.json`. Read the eval results artifact. If the pass count rose, raise the baseline in its own commit.
- [ ] If the run warns **Evals skipped: no Claude credits**, this release has not been checked for tool-choice regressions. Say so in the changelog, watch tool choice closely during the canary, and run `npm run evals` against staging once credits are back.
- [ ] [TEST-PLAN.md](TEST-PLAN.md) has been run on staging in claude.ai, Claude Desktop and ChatGPT, with no blocking ❌.

## 4. Gradual rollout to production

1. [ ] **Approve `deploy-production`** in the GitHub run. It migrates production, uploads `v<version>` and sends **10%** of requests to it, with the rest on the old version, then smoke-checks.
   - By hand instead: `npm run db:migrate:all:production`, `npm run d1:migrate:production`, `npm run release -- production upload`, `npm run release -- production canary 10`, then `npm run smoke:production`.
2. [ ] **Watch for 15 minutes** (section 6). Run `npm run release -- production status` to see both versions and their shares.
3. [ ] **Approve `promote-production`**, or run `npm run release -- production promote`. 100% now goes to the new version.
4. [ ] **Watch again for the first hour**, then check once more the next day. Queues, the cron and Workflows only show problems when they run.
5. [ ] **Tag the commit** `step-18-v<version>` in GitHub Desktop and push the tag.
6. [ ] **Tell the clients** anything marked **Action:** in the changelog (for example, reconnect).

During a canary each request goes to one version or the other, so a user can see both within a minute. That's safe only because both versions use the same, already-migrated database. It's also why the canary is short, and why tool inputs and outputs change only in ways the old version can live alongside.

## 5. Rollback

Roll back first and investigate after, whenever a release breaks sign-in, a tool or a widget for anyone, or shows any sign of one company seeing another's data.

```powershell
npm run release -- production rollback
```

That sends 100% back to the previous version at once, with no rebuild. To go to an older version, add its ID; `npm run release -- production status` and `npx wrangler versions list --env production` show the IDs.

- [ ] **Smoke check** after a rollback: `npm run smoke:production`.
- [ ] **Watch the logs** until errors return to normal (section 6).
- [ ] **Don't roll back the database.** The migrations were additive, so the old version runs on the new schema. A down-migration would destroy data written since the release.
- [ ] **Look at background work.** Queue messages and Workflow runs started by the bad version are retried by the old one. Look at the DLQs (`learn-mcp-step-18-order-imports-dlq`, `learn-mcp-step-18-events-dlq`) and at any Workflow run in "errored".
- [ ] **Write it down.** Add a changelog line under the version ("rolled back: why"), and fix forward with a new PATCH version. Never reuse a version number.
- [ ] **Data leak?** If a company could see another company's data, the rollback is step one. Then keep the logs (`wrangler tail` output, the audit_log rows), tell the companies affected, and add a cross-tenant test that would have caught it, before the next release.

## 6. What to watch after each release

These are in **Workers & Pages → `learn-mcp-step-18` → Observability**, live with `npx wrangler tail --env production --format pretty`, and in Neon. During a canary, compare the two versions: the Query Builder can filter on `$metadata.scriptVersion.id`.

| Signal | Where and how | Healthy | Act if |
|---|---|---|---|
| Tool errors | Events: `message = "tool call"`, group by `tool` and `errorType` | errors are rare, and mostly `invalid_input` or `refused` (the user's mistake or missing role) | any `exception`, `storage_unavailable` or `not_configured`, or one tool erroring far more than before the release |
| Sign-in | Events on `/api/auth/*` with status ≥ 400; invocation logs for `/mcp` with 401 | 401s only before a client signs in | a burst of failed token exchanges (a secret or a D1 problem): **roll back** |
| Refusals | Events: `errorType = "refused"` grouped by `orgId` and `tool` | rare (a member trying an admin tool) | a new pattern, or any sign of data from the wrong company: **roll back**, then follow section 5 |
| Latency | Traces: the `tool <name>` and `db.transaction` spans, p95 against last week | in line with the previous version | p95 more than doubled (a slow query, or Hyperdrive caching switched on by mistake) |
| Queues | Dashboard → Queues: backlog and the `-dlq` queues; logs `queue.consume` | backlog drains, DLQs stay empty | any message in a DLQ, or a growing backlog |
| Workflows | Dashboard → Workflows → `learn-mcp-step-18-sales-report`: runs by status | runs reach "complete" or wait for approval | runs "errored", or a step retrying again and again |
| Cron (03:17 UTC) | Events: `message = "events: clean-up"` (and `events: clean-up failed for a company`) | one run a day, no failure line | a failure line, or no run |
| Rate limits | Events: `errorType = "rate_limited"` grouped by `orgId` | rare | many companies limited at once (a limit or a counter bug) |
| Audit log | Neon: `select tool, count(*) from audit_log where at > now() - interval '1 hour' group by 1` | one row per tool call | tool calls appear in the logs but no audit rows are written |
| Evals | `npm run evals` against production is optional; the gate already ran on staging | — | users report the model picking the wrong tool: rerun the evals and compare |

Logs and traces are sampled at 100% for now (`wrangler.jsonc`). Lower the sampling only when traffic grows, and never during the first day of a release.

## Practice rollback log

A rollback you have never run is a guess. Practise on staging after any change to the release tooling, and record it here.

| Date | Environment | What was done | Result |
|---|---|---|---|
| 2026-12-10 (UTC) | staging | `release -- staging upload` (v1.0.0, version #2 `b7ccde7c`, 0% traffic), `canary 10` (10% to #2, 90% to #1 `3cc6c8bf`), both versions checked directly with the `Cloudflare-Workers-Version-Overrides` header, `promote` (100% to #2), `rollback` (100% back to #1), `promote` again (100% to #2) | Every step succeeded, with a smoke check after each. The rollback took about 26 seconds from the command to the smoke check passing, with no rebuild and no database change. Staging ends on v1.0.0. Not covered: a rollback under real traffic, and queue messages or Workflow runs in flight. |
