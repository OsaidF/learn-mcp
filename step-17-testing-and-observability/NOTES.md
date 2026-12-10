# Step 17 notes: Testing, evals and observability

Live server: https://learn-mcp-step-17.osaidfarooqui2016.workers.dev/mcp

Step 17 starts from step 16's server, on its own Worker (`learn-mcp-step-17`), Neon branch (`step-17`), auth D1, KV namespace and queues. It adds no new tools. What it adds is the safety net around the server: tests in three layers, an eval set for tool choice, structured logs and traces, and CI.

## Tests in three layers

`npm test` runs all three; each one also runs on its own.

| Layer | Command | What it catches |
| --- | --- | --- |
| Unit | `npm run test:unit` | Logic in one function or Durable Object, with no MCP request and no database: CSV and import plans, report periods, tenant names, event matching, draft alarms, log redaction |
| Integration | `npm run test:integration` | The Worker called over MCP as signed-in test users, through the real middleware, row-level security, queues, Workflow, Tasks and Events, including the cross-tenant isolation suite (`tests/tenancy/`) |
| Widgets | `npm run test:widgets` | The four React widgets rendered in a simulated browser (happy-dom) from fixture tool results: empty and error states, the order form's `create_order` call, task progress |

New in this step:
- **`tests/contract/tools.test.ts`.** It checks each tool's contract:
  - `tools/list` is checked against a committed snapshot, so a reworded description or a changed schema shows up in review.
  - Annotations are correct, and every read-only result matches its `outputSchema`.
  - Bad arguments come back as clear errors.
  - A member is refused every admin tool.
  - `prompts/list` is not offered.
- **`tests/contract/two-users.test.ts`:** two users in one company each keep their own draft.
- **`tests/contract/tool-call-log.test.ts`:** each tool call writes exactly one structured log line, with no personal data.
- **`tests/cron.test.ts`:** the daily event clean-up deletes only old events.
- **Widget tests** in `widgets/*/` (`*.test.tsx`).

Result: 607 tests in 46 files pass locally against the step-17 branch.

## Evals

- `evals/tool-choice.json` has 30 realistic requests from a sales manager (14) and staff (16), covering 23 tools. Each case gives the expected tool, the arguments that matter and the widget. They include ambiguous pairs, multi-turn drafts, and requests where the right answer is no tool. The pass mark is 27/30.
- `npm run evals` (`scripts/run-evals.ts`) sends each prompt to the Claude API, with the deployed server attached through the MCP connector, and scores the tool the model called. It writes `evals/results/claude-api-<date>.md`. It needs an Anthropic API key in `.dev.vars` and costs a little per run.
- `npm run evals:setup` creates a separate eval company ("Stockroom Eval") on the staging server, with a manager and a staff account and a copy of my sales data. Eval writes never touch my real company.
- `evals/results/manual.md` is the manual pass sheet for claude.ai, Claude Desktop and ChatGPT.
- **Status:** the automated run is waiting on API credits, and the manual pass is in progress. Both go in `evals/results/`.

## Observability

Details are in [OBSERVABILITY.md](OBSERVABILITY.md).

- **One JSON log line per tool call** (`message: "tool call"`). It records the tool, user, company, role, client, request ID, duration, result and an `errorType` (`refused`, `invalid_input`, `storage_unavailable`, `exception`…). It records argument names, never their values.
- **Every log line is structured.** All logging goes through `src/observability/log.ts`, which writes one object per line, masks emails, bearer tokens, API keys and connection URLs, and blanks any field named like a secret.
- **Workers Logs and traces are on** in `wrangler.jsonc`, with sampling at 100% while traffic is small.
- **Custom spans** (`src/observability/spans.ts`):
  - `tool <name>` around every tool call
  - `db.transaction`, `db.connect` and `db.query` (fixed SQL text only)
  - `queue.send` and `queue.consume`
  - `workflow.create`, `workflow.status`, `workflow.send_event`, `workflow.terminate` and `workflow.step`
- Checked live with `wrangler tail`: each call wrote one JSON line, and no email or token appeared.

## CI

`.github/workflows/step-17-tests.yml` runs on every push that touches step 17:
1. Typecheck.
2. Unit and widget tests.
3. Set up a throwaway Postgres 18 with pgvector, holding a shared database and the retailer's own database. They're migrated with the same files as Neon, with a non-superuser owner (`BYPASSRLS`, like Neon's) and the `stockroom_app` connector role.
4. All integration tests.
5. `scripts/ci-check-isolation.ts`, which fails the run unless the cross-tenant suite actually ran and passed (not skipped).

It needs no secrets: no Neon, no Cloudflare account and no Anthropic key. **Status:** passing.

Fixes CI needed along the way:
- The secrets are declared in `wrangler.jsonc` (`secrets.required`), so `wrangler types` works without `.dev.vars`.
- The cross-tenant suite resets its two users' rate limits before each test, because against fast local Postgres they passed 20 writes a minute.
