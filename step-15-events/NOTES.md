# Step 15 notes: Events

Live server: https://learn-mcp-step-15.osaidfarooqui2016.workers.dev/mcp

Defense: https://youtu.be/MLamnFKvehY

## Example flow: from an event to a widget or a task

An event is news. What makes it useful is the next step, so every event this server sends carries one suggested follow-up in its `_meta`, under `stockroom/followUp`: the tool to call, its arguments, what the user will see, and whether to ask first. The arguments are built only from fields the payload schema has already checked (a `YYYY-MM-DD` date, a `YYYY-MM` month), never from free text such as a customer's name. The follow-up is a suggestion, not permission: it is an ordinary tool call, checked like any other.

| Event | Follow-up | What the user sees | Ask first? |
|---|---|---|---|
| `order.created` | `list_orders` with `start_date` and `end_date` set to the order's date | The orders table widget (step 9), with the new order in it | No: read-only |
| `sales.threshold_reached` | `generate_sales_report` with `from_month` and `to_month` set to that month | A report task (step 14) and its status widget | Yes: it starts a report run |

### Flow 1: a new order opens the orders table

1. A rep saves an order with `create_order`. The order and its `order.created` event are written in one transaction, and the tool returns at once.
2. The events queue delivers the event to the manager's webhook (ChatGPT), or the manager's client finds it with `events/poll` (or, in Claude, with the `list_recent_events` fallback tool):

   ```json
   {
     "eventId": "evt_3f1c…",
     "name": "order.created",
     "timestamp": "2026-12-09T10:42:07.120Z",
     "data": { "orderNumber": "SO-1042", "orderDate": "2026-12-09", "customerName": "Harbor Lane Café", "total": 81, "currency": "PKR", "source": "create_order" },
     "_meta": {
       "stockroom/followUp": {
         "tool": "list_orders",
         "arguments": { "start_date": "2026-12-09", "end_date": "2026-12-09" },
         "shows": "orders_table_widget",
         "askFirst": false,
         "why": "Shows the new order, with its lines, among that day's orders. Read-only, so it can be called at once."
       }
     }
   }
   ```

3. The model tells the manager "New order SO-1042 from Harbor Lane Café, 81.00 PKR" and calls `list_orders` with those arguments.
4. In Claude and ChatGPT, the orders table widget opens with today's orders, SO-1042 among them.

### Flow 2: a monthly target leads to a report task

1. An admin sets a target: "set our monthly sales target to 500,000" (`update_company_settings` with `monthly_sales_target`).
2. An order takes December past it. The events queue checks the month, records `sales.threshold_reached` once for December and that target, and delivers it with this follow-up:

   ```json
   {
     "tool": "generate_sales_report",
     "arguments": { "from_month": "2026-12", "to_month": "2026-12" },
     "shows": "sales_report_task",
     "askFirst": true
   }
   ```

3. The model says "December just reached its 500,000 PKR target (512,340 across 212 orders). Shall I build a report for December?"
4. After the user says yes, it calls `generate_sales_report` with those arguments. A client that supports Tasks gets a task back and follows it with `tasks/get`; any other client gets a `report_id` to follow with `get_report_status`. Either way, the task status widget shows progress and then the finished report.

These flows are tested in `test/events.test.ts` ("events lead to a widget or a task").

## Client support (checked 2026-12-10)

| Client | Events support | How it sees this server's events |
|---|---|---|
| Claude (web, Desktop) | None yet | The `list_recent_events` tool |
| ChatGPT (Plugins) | Listed as webhook in the extensions client matrix, but not offered to this connector: on 2026-12-10 every request from `openai-mcp` (protocol 2026-07-28) said `eventsCapable: false` and none called `events/*` | The `list_recent_events` tool, until ChatGPT subscribes; then the events queue POSTs each event, signed |
| MCP Inspector | None (no Events UI) | The `list_recent_events` tool, or `npm run events:poll` with an Inspector token |

Push (`events/stream`) is refused with the extension's Unsupported error (-32026): the server is stateless and keeps no open connections.

## Triggering each event and confirming it arrived

The enterprise retailer has its own Neon branch for this step (`step-15` in `learn-mcp-tenant-retailer`, with migration 0014), so step 14's branch is untouched.

### order.created

1. Trigger: in Claude, "create an order for <a customer> with 2 of <a product>" (`create_order`). An order saved with `submit_draft` emits it too. Bulk imports don't (one event per imported row would flood subscribers).
2. Confirm in Claude: ask "what happened today?". Claude calls `list_recent_events` and shows the new order with its suggested `list_orders` call.
3. Confirm in MCP Inspector: connect with Streamable HTTP to the live `/mcp` URL and sign in. In **Tools**, run `list_recent_events` with no arguments: the event is in `structuredContent.events`, with `_meta["stockroom/followUp"]`. Copy `cursor`, create another order, then run it again with `after` set to that cursor: only the new event comes back.
4. Confirm with the raw Events methods: copy the access token from Inspector's OAuth panel, then

   ```powershell
   $env:MCP_URL = "https://learn-mcp-step-15.osaidfarooqui2016.workers.dev/mcp"
   $env:MCP_TOKEN = "<access token from Inspector>"
   npm run events:poll -- --from-start
   ```

   It prints `events/list` and an `events/poll` result. Run the "Next time" line it prints after creating another order: only the new one appears.
5. Confirm in ChatGPT (webhook): with the connector added, ChatGPT subscribes through `events/subscribe`. Run `npx wrangler tail learn-mcp-step-15` while creating an order: you should see `events: webhook subscription stored`, then `events: delivered` with the event ID.

### sales.threshold_reached

1. Set a target just above this month's sales so far: "set our monthly sales target to <this month's total + a little>" (`update_company_settings` with `monthly_sales_target`; `get_sales_summary` shows the month's total). The first time, also give currency, fiscal year start month and the large-sale threshold.
2. Trigger: create an order dated this month that takes the month past the target. The events queue checks the month in the background, so give it a few seconds.
3. Confirm: as for order.created, with `list_recent_events` (`name: sales.threshold_reached`), `npm run events:poll -- --name sales.threshold_reached --from-start`, or `wrangler tail`. The follow-up is `generate_sales_report` for that month with `askFirst: true`, so Claude offers the report rather than starting it.
4. It fires once per month and target. To see it again this month, set a different target (still below the month's total once the next order is in) and create another order.

### Checking what a client sends

`wrangler tail learn-mcp-step-15` shows one `mcp: request` line per call (method, client name, protocol version, and `eventsCapable`: whether the client said it supports Events), and one `events: call accepted` or `events: call refused` line per Events method (company, user, event, the callback's host only, and the refusal's code and message). Neither logs the parameters, the callback path, the secret or the token.

- No `events/subscribe` line at all: the client never tried to subscribe.
- `events: call refused` with code -32027: the callback didn't pass the verification challenge (`data.reason` says why). -32602: a bad URL, secret or arguments.
- `events: call accepted` for `events/subscribe`: a row is now in `event_subscriptions`.

## Tests

- `test/events.test.ts`: emitting, polling, signed webhook delivery, the threshold firing once, and the follow-up flows above.
- `test/events-isolation.test.ts`: two companies in the shared tables, each with a webhook. Neither ever gets the other's events, by webhook, `events/poll` or `list_recent_events`, nor through queue messages forged to point at the other's event or company. A duplicate delivery (the same message again, two in one batch, three at once, or a repeated fan-out) reaches the receiver once.
