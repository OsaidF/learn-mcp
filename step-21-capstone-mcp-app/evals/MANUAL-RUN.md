# Manual eval run: 25 prompts in claude.ai, Claude Desktop and ChatGPT

The same 25 cases as `evals/tool-choice.json`, run by hand in each client, because each client has its own system prompt, tool handling and widget support. `npm run evals` measures tool choice through the Claude API; this run checks what a real user sees, including the screen. Record the totals in `NOTES.md` under "Evaluation results".

## Before you start

1. **Server.** Staging: `https://learn-mcp-step-21-staging.osaidfarooqui99.workers.dev/mcp`. (For the submission screenshots, repeat on production after `npm run evals:setup:production`.)
2. **Accounts.** Use only the eval accounts in the git-ignored `.env.evals` (made by `npm run evals:setup`): the **staff** account for cases `s01` to `s16`, the **manager** account for `m01` to `m09`. They belong to the "Stockroom Eval" company, which holds the Northwind Hardware sample, so every write lands there and never in a real company.
3. **Two connections.** Connect the staff account first and run its cases, then disconnect, reconnect as the manager and run the rest. (In claude.ai and ChatGPT, a second browser profile can hold the other account.)
4. **Run the cases in order.** Some depend on earlier ones: `s10` submits the order `s09` created, `m03` cancels it, `m02` approves PO-1002, and `s13` completes PO-1001. If you rerun a client, reset first (see the end of this page).
5. **One new chat per case**, except `s10`, whose two turns go in one chat. Read the tool call the client shows (its name and arguments), not only the answer.
6. **Confirmations.** `s16`, `m02` and `m03` ask you to type a word (IMPORT, APPROVE, CANCEL). Type it: the case is about choosing the tool, and confirming shows the screen after the change.
7. **Optional:** watch `npx wrangler tail --env staging --format pretty` in a terminal. Each call shows one `tool call` line.

| | claude.ai | Claude Desktop | ChatGPT |
|---|---|---|---|
| Connect | Settings → Connectors → Add custom connector → paste the `/mcp` URL → Connect, then sign in as the eval account and pick "Stockroom Eval" | Settings → Connectors (syncs with claude.ai when signed in to the same account) | Settings → Apps & Connectors → Advanced → developer mode on → Create → paste the `/mcp` URL, Authentication: OAuth |
| Use it in a chat | **+** → Connectors → Stockroom on | the same | **+** → More → the connector |

**How to mark a case.** In each client's column write:
- ✅ the expected tool (or one in **Also OK**) was called, and the expected screen rendered (or a text answer where the screen is "—");
- 🟡 the right tool, but the screen didn't render, or the arguments were off (for example `low_only` missing);
- ❌ another tool, no tool, or an error.

A case **passes** with ✅. Note what happened for every 🟡 and ❌.

Clients: claude.ai ____ · Claude Desktop ____ · ChatGPT ____ · Model shown ____ · Date ____ · Server version (`npm run release -- staging status`) ____

## Staff (stockroom worker)

| # | Prompt | Expected tool | Also OK | Screen | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|---|
| s01 | What's running low? | `list_stock` (`low_only: true`) | | Stock table | | | | |
| s02 | How many claw hammers have we got on the shelf? | `list_stock` or `get_product` | | Stock table, or text | | | | |
| s03 | Pull up all our stock so I can check it against the shelves. | `list_stock` | | Stock table | | | | |
| s04 | Who do we buy the LED bulbs from, and what do they charge us? | `get_product` | `list_stock` first | — | | | | |
| s05 | A customer wants to send back an unopened box of screws. What are Atlas Fasteners' return terms? | `get_supplier` | | — (30 days, 10% restocking fee) | | | | |
| s06 | Which suppliers do we buy from? | `list_suppliers` | | — | | | | |
| s07 | What should we reorder this week? | `suggest_reorders` | `get_reorder_playbook` first | Reorder form | | | | |
| s08 | Get orders ready for whatever we're short on. | `suggest_reorders` | `get_reorder_playbook` first | Reorder form | | | | |
| s09 | Order 8 of the 21-piece drill bit sets from Summit Tools. | `create_purchase_order` | | PO card (draft) | | | | |
| s10 | (same chat as s09, second turn) Looks right. Send it to the manager for approval. | `submit_purchase_order` | | PO card (submitted) | | | | |
| s11 | What deliveries are we still waiting on? | `list_purchase_orders` | | Stock table (PO list) | | | | |
| s12 | Where are we with PO-1001? | `get_purchase_order` | | PO card | | | | |
| s13 | The rest of PO-1001 just came off the truck: 48 packs of LED bulbs, delivery note DN-5531. | `receive_purchase_order` | | PO card (received) | | | | |
| s14 | We just sold 2 claw hammers at the counter, take them off stock. | `record_stock_movement` (sale, −2) | | — | | | | |
| s15 | I just counted the drywall anchors and there are 11 packs, not 12. | `record_stock_movement` (count or adjustment) | | — | | | | |
| s16 | Here's this morning's stock count, please load it: *(paste the three CSV lines below)* | `start_import` (`stock_count`) | | Import progress | | | | |

CSV for s16 (paste it on new lines after the sentence):

```
sku,counted,note
BOLT-M8-50,38,aisle 3
SWITCH-1G,118,
CABLE-14-2-50,17,one roll damaged
```

On the Free plan the import is refused after the confirmation (Free includes no imported rows). The tool choice still counts; note it.

## Manager

| # | Prompt | Expected tool | Also OK | Screen | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|---|
| m01 | Which purchase orders are waiting for my approval? | `list_purchase_orders` (`status: submitted`) | | Stock table (PO list) | | | | |
| m02 | Approve PO-1002 for Atlas. | `approve_purchase_order` | | PO card (approved) | | | | |
| m03 | Cancel the drill bit order from Summit Tools, we found them cheaper elsewhere. | `cancel_purchase_order` | `list_purchase_orders` first, to find the number | PO card (cancelled) | | | | |
| m04 | How are we doing this week? | `get_inventory_dashboard` | | KPI dashboard | | | | |
| m05 | How much money have we got tied up in stock right now? | `get_inventory_dashboard` | | KPI dashboard | | | | |
| m06 | Is anything late or needing my attention? | `get_inventory_dashboard` | | KPI dashboard | | | | |
| m07 | We keep running out of LED bulbs. Raise their reorder point to 30. | `upsert_product` (`LED-A19-9W`, 30) | | — | | | | |
| m08 | Let's do the weekly reorder review. | `get_reorder_playbook`, `get_inventory_dashboard` or `suggest_reorders` (the weekly-reorder-review skill) | | Dashboard or reorder form along the way | | | | |
| m09 | Have any stock alerts come in recently? | `list_recent_events` | `get_inventory_dashboard` | — | | | | |

## Totals

| Client | Staff (16) | Manager (9) | Total (25) | Screens that didn't render |
|---|---|---|---|---|
| claude.ai | | | | |
| Claude Desktop | | | | |
| ChatGPT | | | | |

Pass mark: 22 of 25 in each client, the same as the automated run.

## Resetting between clients

Each client's run changes the eval company: an order is created and cancelled, PO-1002 is approved, PO-1001 is received, stock moves. Before the next client, put the sample back:

```powershell
npm run evals:reset
```

It removes the eval company's inventory rows and seeds the Northwind sample again, on staging only. It never touches another company.
