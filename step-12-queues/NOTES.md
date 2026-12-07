# Step 12 notes

**Live MCP URL:** https://learn-mcp-step-12.osaid-mcpserver.workers.dev/mcp

The step 11 server, plus background bulk order imports through Cloudflare Queues. `bulk_import_orders` checks a CSV, records the import in Neon, puts the orders on the `order-imports` queue and answers at once with an import ID. The same Worker that serves `/mcp` consumes the queue in batches and writes the orders. `get_import_status` reports progress and the lines that failed, with the reason for each. Nothing is kept in the Worker's memory between requests or between batches.

## The queues

- **`order-imports`**: bound as `ORDER_IMPORTS`. This Worker is both its producer and its only consumer (`queue()` in `src/index.ts`, which calls `src/import/consumer.ts`).
- **`order-imports-dlq`**: the dead-letter queue. It has no consumer, so messages wait there for 4 days to be looked at in the dashboard.

| Consumer setting | Value | Why |
| --- | --- | --- |
| `max_batch_size` | 10 | Up to 10 messages (about 500 CSV lines) per consumer call, so fewer trips to Neon |
| `max_batch_timeout` | 5 s | A small import doesn't wait long for a full batch |
| `max_retries` | 5 | A database failure gets 6 tries in total. Bad data is never retried |
| `retry_delay` | 30 s | The code doubles it on each try, up to 10 minutes, so a sleeping database has time to wake |
| `max_concurrency` | 2 | Order numbers are taken under a per-company lock anyway, and Neon is spared a burst of connections |

## The tools

| Tool | What it does | Annotations |
| --- | --- | --- |
| `bulk_import_orders` | Admins only. Checks the rate limit, the role, the header and the size limits (at most 2,000 lines and 200,000 characters, at most 50 lines per order), records the import, sends the orders to the queue and returns the import ID | write, not destructive, not idempotent |
| `get_import_status` | The caller's own imports only: status, lines imported and failed, batches done, the first 10 failed lines, and a count by reason when there are more | read-only, idempotent |

**CSV format:** the header is `order_ref,order_date,customer_email,product,quantity`, in any order. There is one line per order line, and lines that share an `order_ref` become one order. Each imported order gets a new SO number and today's catalog prices, and keeps its CSV line and `order_ref` in `source_row` and `source_ref`.

## The message

```ts
{ v: 1,
  envelope: { orgId, userId, requestId },   // the step 7 tenant envelope, with no role in it
  importId, batchNo,
  orders: [{ ref, lines: [{ row, orderDate, customerEmail, product, quantity }] }] }
```

A message holds whole orders only, up to 50 lines. That way an order is always written in one transaction by one consumer call.

## Idempotency (at-least-once delivery)

A message can arrive twice, or two copies can arrive at the same moment. The import guards against that in three layers:

1. **The batch marker.** Each message's orders and an `import_batches` row are written in **one transaction**, so a message is either fully written or not written at all. If the row already exists, a repeated message is skipped.
2. **A row lock.** The import's row is locked (`for update`), so two messages of one import update its status one after the other.
3. **A unique index.** `(org_id, source_import_id, source_row)` is unique on `orders`. If two copies race, the second one's insert fails with 23505 and is treated as "already done".

## Retries and the DLQ

- **Bad data never retries.** An unknown product or customer, a bad date, a quantity of 0, an empty `order_ref`, or lines of one order that disagree are all recorded in `import_row_errors` with a reason, and the message is acked. One bad line stops its whole order, and the order's other lines say which line caused it.
- **A database failure retries,** waiting 30 s, 60 s, 120 s and so on, up to 10 minutes.
- **On the last try,** the lines are recorded as failed first and the batch is marked done. The message then goes to the DLQ, so the import still finishes with honest numbers.
- **A message that can't be read** is acked and logged without its contents, because retrying it would never help.

## Tenant isolation and authority at run time

- **Before every message,** the consumer re-checks in D1 that the user who started the import is **still a member of the company and still an admin**. If they were removed or demoted, the import is marked `refused`, with the reason, and nothing more is written.
- **The service identity.** That refusal is recorded under the import service's own identity, scoped to the company the message names. The log says so (`actor: service:order-imports`).
- **The import must match.** It must belong to the company in the envelope and to the user who started it. An import ID from another company writes nothing at all.
- **The data path.** Writes go through `forTenant` and the step 7 tenant router, so row-level security applies, and an enterprise company's import lands in its own database.
- **The new tables.** `imports`, `import_batches` and `import_row_errors` carry `org_id` and are protected by forced row-level security, like every other business table.

## Tests

All 314 tests pass. The ones added or changed in this step:

- `test/import-plan.test.ts`: reading the CSV, header and size checks, packing orders into messages, the per-line checks, and the retry delays.
- `test/order-import.test.ts`:
  - a full run through the local queue;
  - a message delivered twice, including at the same moment;
  - the failure summary;
  - imports visible only to the user who started them;
  - retries, and unreadable messages;
  - a user **removed** mid-import and a user **demoted** mid-import, whose remaining batches are refused.
- `tests/tenancy/cross-tenant.test.ts`:
  - a queue message aimed at the other company's import, in both directions;
  - the two new tools included in the every-tool attack.
- `test/rls.test.ts`, `test/sales-tools.test.ts` and `test/rate-limit.test.ts` now include the new tables and tools.

## Setup for this step

- **Neon:** branch `step-12`, made from `step-11` in project learn-mcp-2. Migration `0011_order_imports.sql` is applied there and to the enterprise retailer's database (`dev` and `main`).
- **Hyperdrive:** `learn-mcp-step-12`, with caching off, as `stockroom_app`.
- **Auth:** this step has its own D1, `learn-mcp-step-12-auth`, copied from step 11's users and companies.
- **Sample CSV:** `samples/orders-import.csv` has 12 lines. 5 are imported and 7 fail, each failing for a different reason.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (200,000 characters). The MCP File Uploads extension, an experimental draft, would change this:

- `bulk_import_orders` would first return an upload target: a pre-signed URL to Cloudflare R2, for a key such as `org:<orgId>:imports/<importId>.csv`, built with `tenantKey`. The client would send the file there directly, so the bytes never pass through the model.
- A second call, or an R2 event notification, would start the import. A producer would read the file from R2 in chunks and send the same messages as today.
- The size limit could then grow to what the queue and Neon can handle, rather than what fits in a conversation.

## Queue or Workflow?

A **Queue** suits this import: many small, independent pieces of work (batches of orders). They can run in any order, and each one is retried on its own. A **Workflow** (step 13) suits one job with ordered steps, waits and a status to check: for example, "import, then recalculate the summaries, then email the admin when done". A Workflow could drive this queue as one of its steps.
