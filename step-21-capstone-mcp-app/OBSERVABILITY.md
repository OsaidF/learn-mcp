# Observability: where to look when something breaks

This server writes **structured JSON logs** (every line is one object with named fields) and **traces** (a timeline of each request, broken into spans). Both go to Cloudflare's Workers Observability, switched on in `wrangler.jsonc` (`observability.logs` and `observability.traces`). This page says what is recorded, where to find it, and how to work through the common failures.

## What is recorded

### One line per tool call

Every tool call, whatever its outcome, writes exactly one log line with `message: "tool call"`. The audit wrapper writes it (`src/audit/audit.ts`), so no tool can forget it:

```json
{
  "level": "warn",
  "message": "tool call",
  "tool": "approve_purchase_order",
  "userId": "Yx3…",
  "orgId": "iAz7…",
  "role": "staff",
  "tier": "shared",
  "clientId": "https://claude.ai/…",
  "requestId": "6f0c…-…",
  "durationMs": 184,
  "result": "error",
  "errorType": "refused",
  "argNames": ["po_number"]
}
```

| Field | Meaning |
| --- | --- |
| `level` | `info` for success, `warn` for a refusal, limit or the tool's own error, `error` for a crash or unreachable storage |
| `result` | `ok`, `error`, `refused`, `rate_limited`, `confirm_asked` (asked the user to confirm) or `task` (started long-running work) |
| `errorType` | `null` on success. Otherwise `refused`, `rate_limited`, `invalid_input`, `storage_unavailable` (the database didn't answer), `not_configured` (a company's database binding is missing), `tool_error` (the tool explained what's wrong, such as an unknown SKU or a PO in the wrong status) or `exception` (the tool threw: a bug) |
| `error` | Only for `exception`: the error's kind, Postgres code and message, never its stack or detail |
| `requestId` | Joins this line to everything else the request did: the audit row, import messages and events |
| `argNames` | Which arguments were passed. **Never their values.** |

The same call also lands in the company's `audit_log` table in Neon (step 16). That table is the durable record and keeps rows longer than Workers Logs does. The log line is the copy you can search quickly.

### Every other log line

Every other log line also goes through `src/observability/log.ts`: `log.info`, `log.warn` and `log.error` each write one object `{ level, message, ...fields }`. Workers Logs indexes each field, so you filter on `orgId = "…"` instead of searching text. The messages start with their area, so you can filter on that:

| Message starts with | Written by |
| --- | --- |
| `mcp: request` | `src/index.ts`, once per `/mcp` request: the JSON-RPC method, client name and protocol version |
| `start_import:`, `import:`, `import refused` | `start_import` queuing a file, and the imports queue consumer: a message that failed, a refusal (removed, demoted or plan ended) with its `importId` |
| `events:` | event publishing, fan-out, webhook delivery and clean-up |
| `confirmation:` | typed confirmations accepted or refused |
| `<tool>: plan limit reached`, `<tool>: the plan check failed` | the per-company plan check (`src/billing/enforce.ts`) |
| `stripe webhook:` | Stripe events: processed, ignored, bad signature, or failed (Stripe retries) |
| `change_plan:` | a retry after the user came back from Stripe |
| `settings cache`, `playbook cache` | KV cache misses or failures (the tool falls back to Neon) |
| `<tool> failed`, `<method> failed` | `withStorageErrors` and the events extension: the real error behind a `storage_unavailable` result |

### What is never logged

Logs are read outside any one company, so `redact()` in `src/observability/log.ts` runs on every field before it is written:

- **Secret fields.** A field whose name looks secret (`token`, `password`, `secret`, `authorization`, `cookie`, `apiKey`, `signature`, `connectionString`, `databaseUrl`…) has its value replaced with `[redacted]`.
- **Emails, keys and URLs inside text.** Email addresses are masked to `b***@domain`. Bearer tokens, `sk-ant-…` keys and `postgres://…` URLs are replaced, wherever they appear in a string.
- **Size.** Long strings, long lists and deeply nested objects are cut down.

Redaction is the safety net, not the plan. Log IDs, counts and outcomes, never rows, tool arguments, CSV text, supplier terms or confirmation tokens. Two checks enforce this:

- `tests/unit/observability.test.ts` pins the redaction rules.
- `tests/audit-and-limits.test.ts` drives real calls and fails if a token, secret, password or email reaches any log line.

### Traces and custom spans

Cloudflare traces each request by itself, including outgoing `fetch` calls, KV, Durable Object calls and the queue handlers. `src/observability/spans.ts` adds the spans only this code knows about:

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | every tool call (`src/audit/audit.ts`) | `mcp.tool.name`, `stockroom.org_id`, `stockroom.request_id`, `stockroom.tier` |
| `db.transaction` | each `forTenant` call (`src/db/tenant.ts`) | `db.mode` (read or write), `stockroom.database` (shared or the dedicated binding), `db.query_count` |
| `db.connect` | opening the connection through Hyperdrive | — |
| `db.query` | each query in the transaction | `db.query.text` (the fixed SQL only, never the parameters), `db.response.returned_rows` |
| `queue.send` | sends to the import queue (`src/import/send.ts`) and the events queue (`src/events/emit.ts`) | `messaging.destination.name`, `messaging.batch.message_count` |
| `queue.consume` | each batch a consumer handles (`src/index.ts`) | the queue name and message count |

Spans nest by async context. A slow `list_stock` shows a `tool list_stock` span, and inside it one `db.transaction` with its `db.connect` and `db.query` children. A span whose work threw is marked as an error, with the error's kind and Postgres code.

## Where to look

| You want | Go to |
| --- | --- |
| Live lines while you test in Claude or ChatGPT | `npx wrangler tail --env production --format pretty` (or `--env staging`; `--format json`, piped to a file) |
| Search the last few days | Cloudflare dashboard → **Workers & Pages** → `learn-mcp-step-21` (production) or `learn-mcp-step-21-staging` → **Observability** → **Events**. Use the Query Builder to filter and group on fields such as `message`, `tool`, `errorType`, `orgId` and `requestId`. |
| One request's timeline | The same Observability page → **Traces**. Open a trace from a log line, or find it by its time and status. |
| Durable history of tool calls | `select * from audit_log where org_id = '<org>' order by at desc limit 50` on the environment's Neon branch (`main` for production, `staging` for staging, in project `stockroom-inventory`; Harbor's rows are in `stockroom-inventory-harbor`), as the owner role |
| Queue backlog and dead letters | Dashboard → **Queues** → `learn-mcp-step-21-imports` or `learn-mcp-step-21-events` (staging: `learn-mcp-step-21-staging-…`), and their `-dlq` queues |
| Plan and payments | `get_my_plan` for the company; Stripe dashboard (test mode) → **Events** for what Stripe sent, then filter `message` starting with `stripe webhook:` |

Logs and traces are kept only for a few days and have usage limits. That's why the sampling rates in `wrangler.jsonc` are `1` (everything) while traffic is small. Lower them before real traffic.

## Common failures, and the first query to run

Start every investigation from the `tool call` line, then follow its `requestId`.

1. **"The tool says the database didn't respond."** Filter `message = "tool call"` and `errorType = "storage_unavailable"`, then open the matching `<tool> failed` line with the same time.
   - Its `code` is the Postgres error code. `57014` is the 10-second statement timeout. `28P01` means wrong password: check the Hyperdrive config. `ECONNREFUSED` means Neon or Hyperdrive is down.
   - In the trace, check whether the time went to `db.connect` or to one `db.query`.
2. **"A tool crashed" (`errorType = "exception"`).** The line's `error` field has the kind and message. A crash is a bug, because tools should return clear errors. Reproduce it with the tool's integration test, then fix it there first.
3. **"A user says they were refused."** Filter on `userId` and `errorType = "refused"`. The `role` field shows what the server read from D1 on that call, so a staff member asking to approve an order shows up immediately. If there's no `tool call` line at all, the request failed before the tool ran (401 or 403). Look for the `mcp: request` line and the invocation log's status.
4. **"Calls are slow."** Group `tool call` lines by `tool` and look at `durationMs` (p95). Open a slow request's trace:
   - many short `db.query` spans means an N+1 pattern
   - one long `db.query` means you need an index (the span shows its SQL)
   - a long `db.connect` points at Hyperdrive or Neon cold starts
5. **"The import never finished."** Use `get_import_status` first: it shows the status, the reason for a refusal, and the failed rows. Then find the `start_import` `tool call` line and its `requestId`; there should be a `queue.send` span there. Filter `message` starting with `import`: a refusal says why (removed, demoted, plan ended). Check the `-dlq` queue for messages that failed too often.
6. **"A call was refused for the plan."** Filter `message` ending with `plan limit reached`: the line names the plan, the meter (`calls`, `import_rows` or `members`) and the limit. If the company says it has paid, look for `stripe webhook:` lines: a `bad signature` means `STRIPE_WEBHOOK_SECRET` doesn't match the endpoint.
7. **"Webhooks aren't arriving."** Filter `message` starting with `events:` and the `subscriptionId`. You'll see `delivered`, `refused` (with the receiver's status), `will retry` (with the reason) or `ended`.
8. **"The model picked the wrong tool or screen."** That isn't in the logs; it's an eval question. Group `tool call` lines by `tool` for a session to see what the model actually called, then check the case in `evals/tool-choice.json` (`npm run evals`, or the manual run in `evals/MANUAL-RUN.md`).

## Adding to it

- **Logging:** use `log.info`, `log.warn` or `log.error` from `src/observability/log.ts`, never `console.*` directly. Start the message with the area name, and pass IDs as fields, not inside the message text.
- **Tracing:** wrap new storage or queue calls in `withSpan(name, attributes, work)` from `src/observability/spans.ts`. Keep span names low-cardinality (for example `db.query`, not one name per SQL statement) and put the variable part in an attribute.
- **Testing:** if you add a field that might carry user content, add a case to `tests/unit/observability.test.ts`.
