# Step 11 notes

**Live MCP URL:** https://learn-mcp-step-11.osaid-mcpserver.workers.dev/mcp

The step 10 server, with a `UserState` Durable Object for each signed-in user in each company. It holds two things: a draft order the user builds over several messages, and a per-user write rate limit. The `/mcp` handler is still stateless (`createMcpHandler`, with a fresh `McpServer` per request). Tools reach the user's object through the `USER_STATE` binding only when they need it, and nothing is kept in the Worker's memory between requests.

## The Durable Object

- **Class:** `UserState` (`src/state/user-state.ts`), with SQLite storage. It is declared in `wrangler.jsonc` under `exports` and bound as `USER_STATE`.
- **Name:** `org:<orgId>:user:<userId>`, built by `tenantObjectName` (step 7) in `userState(tenant)` (`src/state/user-state-stub.ts`). That function is the only way code reaches an object.
- **Storage:** its own private SQLite database, with four tables:
  - `draft`: customer, order date, version, last change, submit hold
  - `draft_line`: product and quantity, up to 50 lines
  - `write_call`: timestamps for the rate limit
  - `meta`: the version counter
- **Consistency:** every check-and-write runs inside one method using only storage calls, so the object's input and output gates make it atomic. `submit_draft` has to wait on Postgres in the middle, so it holds the draft with a version check instead: claim it, save the order, then empty it.

### Why not McpAgent

The old McpAgent pattern ran each MCP session inside its own Durable Object. The 2026-07-28 spec removed protocol sessions, so there is no session to key on. A reconnect, or the same user in Claude and then ChatGPT, would have started from an empty object. `UserState` is keyed by *who* the user is rather than by a connection, so the same draft follows them into any conversation and either client.

## Draft order tools

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Sets the customer, the date or product quantities in the draft. A quantity of 0 removes the line, and "make that 5" sets the quantity to 5 rather than adding 5 | write, not destructive, idempotent |
| `view_draft` | Shows the draft | read-only, idempotent |
| `clear_draft` | Throws the draft away | write, destructive, idempotent |
| `submit_draft` | Checks the draft, saves it as an order in Neon through the same `saveOrder` path as `create_order`, then empties the draft | write, not destructive, not idempotent |

- If a customer or product name is wrong, the order is not saved and the draft stays as it was, so the user can fix it and submit again.
- Once the order is saved, `submit_draft` never reports failure. A failed-looking answer would invite a second submit, and a second order.

## Rate limit

- **The limit:** at most **20 write-tool calls per user per minute**, counted over a sliding window in the user's own object (`src/tools/rate-limit.ts`). Refused calls don't count.
- **Which tools:** all 9 write tools check it first, before any other work: `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `invite_member` and `remove_member`.
- **Read-only tools** never count and keep working while a user is limited.
- **When the limit is hit:** the tool returns a recoverable error: `Rate limit reached (429): … <tool> did nothing. Try again in N seconds…`.
- **If the limit can't be checked:** the write is refused, so a write tool never runs unchecked.

## Clean-up alarm

- **When it is set:** every change to the draft sets the object's alarm for 24 hours later. When the alarm fires, it deletes a draft nobody has touched for 24 hours. If the draft changed since, it sets the alarm again for 24 hours after that change.
- **Interaction with submit:** it never deletes a draft that is being submitted. Clearing or submitting the draft cancels the alarm.
- **Repeated alarms:** alarms can arrive more than once, so the handler is idempotent.
- **When no requests arrive:** an object is evicted from memory after a few seconds idle. Its SQLite data stays, and the alarm wakes it on schedule even if nobody calls it. With no draft, the object costs nothing but its small amount of storage.

## Tenant isolation

- **No tool can choose an object.** The object name comes only from the verified token and the per-request membership check. No tool takes a company or user ID; the draft tools other than `add_to_draft` take no input at all.
- **Separate objects:** the same user in two companies gets two objects, and two users in one company get two objects. A draft or a rate-limit count never crosses between them.
- **Orders still pass row-level security.** `submit_draft` saves through `forTenant(tenant, "write")`, under the same policies as `create_order`.
- **Removed users:** a user removed from a company can no longer reach their object, because the membership check fails first. The alarm then removes any draft left in it.
- **Tests:**
  - `tests/tenancy/user-state.test.ts`: object naming and separation.
  - `tests/tenancy/cross-tenant.test.ts`: an attacker can't see, change, clear or submit a victim's draft.

## Tests

`npm test`: 23 files, 291 tests, all passing. New in this step:
- `test/rate-limit.test.ts`: the window, concurrency, separate counts, and every write tool returning the 429
- `test/draft-alarm.test.ts`: the alarm cases
- `tests/tenancy/user-state.test.ts`
- draft attack cases in the cross-tenant suite

## Deployment

- **Worker:** `learn-mcp-step-11`, deployed separately so earlier steps stay live.
- **Neon:** branch `step-11`, created from `step-10`, reached through its own Hyperdrive config with caching off, as the `stockroom_app` role. No new Neon migrations in this step.
- **Auth:** its own Better Auth D1 database, `learn-mcp-step-11-auth`, and its own `BETTER_AUTH_SECRET`.

## Seeing it in the Cloudflare dashboard

- **The objects:** Storage & databases → Durable Objects → `UserState` (learn-mcp-step-11) lists the objects and their metrics. Data Studio shows an object's SQLite tables.
- **Refused writes:** Workers & Pages → learn-mcp-step-11 → Logs. Search for `write rate limit reached`.
