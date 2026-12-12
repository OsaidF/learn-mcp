# Client: Stockroom Inventory for [business name]

This is the client file for one real small business (or a classmate playing one) who tries Stockroom Inventory: what they told us, what we proposed, what it costs, what they said at the demo, and whether it passed their own tests. The product design is in [NOTES.md](NOTES.md); this file is about one client.

> **Status (2026-12-12): draft.** The proposal and the price are written. The discovery notes, demo feedback and acceptance results are **not filled in yet**: they must come from the real interview and demo, in the client's own words. Replace every `[…]` and every "_to fill in_" before submitting, and delete this note.

### How to use this file

The client is a real small business, or a classmate playing one. A classmate should play a real shop they know, such as a family business, a shop they worked in or one nearby, and answer as that owner would, without reading this file first.

There are three meetings:

1. **The interview, 30 minutes.** Use the agenda and questions in section 1. Take rough notes, then fill in section 1 the same day while you still remember.
2. **The proposal and demo, about 30 minutes, a few days later.** Send section 2 and section 3 first, then run the demo in section 4.
3. **Acceptance, about 20 minutes.** The client tries the five tests in section 5 themselves, and you mark each one.

**Their words, not ours.** Every answer, quote and test sentence must be what the client actually said. Nothing in this file may be made up, by you or by an AI. If they didn't answer something, write "not asked" or "didn't know".

**Privacy.** Ask before you quote them, and say this file goes into a public GitHub repository. Write first names and roles only. Leave out emails, phone numbers, addresses, real supplier prices and real customer names. If they would rather stay anonymous, write "[a hardware shop in Karachi]" instead of the name.

| | |
|---|---|
| Business | [name], [city] |
| What they sell | [for example: hardware and electrical supplies to tradespeople and walk-in customers] |
| People | [number] staff, [number] manager(s), owner [first name] |
| Contact | [first name and role only; no email or phone in this file] |
| Interview | [date], 30 minutes, [in person / call] |
| Demo | [date], on staging (`https://learn-mcp-step-21-staging.osaidfarooqui99.workers.dev/mcp`) |

---

## 1. Discovery notes (30-minute interview)

**Agenda (30 minutes).**

| Minutes | Part | Goal |
|---|---|---|
| 0–3 | Introduction | Who you are, why you're asking, how long it takes, and whether you may quote them. Don't pitch the product yet. |
| 3–8 | Their shop | What they sell, to whom, how many people, how many products and suppliers (the numbers below) |
| 8–22 | How stock works today | Questions 1–7. Ask them to **show you**, if they can: the spreadsheet, the notebook, the WhatsApp group with suppliers |
| 22–27 | Who may do what, and tools | Questions 8 and 9 |
| 27–30 | Value and next step | Question 10, then agree a date for the demo |

**Good interview habits.** Ask about the last time it happened ("Tell me about the last time you ran out of something"), not what usually happens. Ask "how much time does that take?" and "what did it cost you?" to get numbers. Then stay quiet and let them talk. Don't describe the product's features during the interview: you're there to learn how their shop works, not to sell.

**The numbers to come back with.** These decide the plan and the price in section 3.

| | Their answer |
|---|---|
| Products (SKUs) they stock | _to fill in_ |
| Suppliers they order from | _to fill in_ |
| Purchase orders a week | _to fill in_ |
| People who would use it (and who is manager or owner) | _to fill in_ |
| Rows in their biggest spreadsheet (price list or stock count), and how often it changes | _to fill in_ |
| Hours a week spent on counting, ordering and chasing deliveries | _to fill in_ |
| The last stock-out or ordering mistake, and what it cost them | _to fill in_ |

**Questions.** Ask these in order, write down their answers in their own words, and keep quotes short. The right-hand column is what each answer decides in the product.

| # | Question | Their answer | What it decides |
|---|---|---|---|
| 1 | How do you know today what's in stock and what's running low? | _to fill in_ | Whether `list_stock` with low-stock first is the main screen |
| 2 | Who orders from suppliers, how often, and how (phone, email, a portal)? | _to fill in_ | Draft-then-approve purchase orders; who is staff and who is manager |
| 3 | Does anyone have to approve an order before it goes out? Above what amount? | _to fill in_ | The manager approval step and the playbook rules |
| 4 | When a delivery arrives, how do you check it against what you ordered? | _to fill in_ | `receive_purchase_order` with part deliveries |
| 5 | Where do your supplier price lists and stock counts live (spreadsheets, paper, a till system)? How many rows? | _to fill in_ | CSV imports, and which plan's import allowance fits |
| 6 | Do you have written rules for reordering ("never order X from Y", "split big orders")? | _to fill in_ | The company playbook skill |
| 7 | What goes wrong most often today: running out, over-ordering, lost deliveries, wrong prices? | _to fill in_ | Which acceptance tests matter most |
| 8 | Do you already use Claude or ChatGPT at work? On phones, laptops, both? | _to fill in_ | Which client to demo in first |
| 9 | Who should **not** be able to change prices or approve orders? | _to fill in_ | Roles (owner, manager, staff) and the adjustment threshold |
| 10 | What would make this worth paying for each month? | _to fill in_ | The plan and the price in section 3 |

**Starting assumptions to confirm.** The design was based on Stockroom's own brief (NOTES.md, "Client needs"): stock and price data arrive both as CSV files and by hand; a manager approves orders in the chat; reorder rules are written in prose; supplier documents are a few short pages; alerts should be pushed. Mark each one here as confirmed or wrong for this client:

- CSV and by hand: _confirmed / wrong: …_
- Manager approves in the chat: _confirmed / wrong: …_
- Written reorder rules: _confirmed / wrong: …_
- A few short supplier documents: _confirmed / wrong: …_
- Pushed alerts wanted: _confirmed / wrong: …_

**Summary in one sentence:** _to fill in (their main problem, in their words)._

---

## 2. Proposal (one page)

### The problem

[Business name] tracks stock in [their current way]. [Their main problem from question 7, in one sentence.] Staff spend [time] a week on [counting, chasing orders, re-keying price lists], and the owner finds out about shortages only when a customer asks.

### What you get

Stockroom Inventory, an assistant your staff use inside Claude or ChatGPT. They ask in plain words and the right screen appears in the chat:

- **"What's running low?"** shows a stock table, lowest first.
- **"What should we reorder?"** opens a reorder form, grouped by supplier, using your reorder points and your written rules.
- **Purchase orders** go draft → submitted → approved by a manager → received, part deliveries included, on one card.
- **Stock counts and supplier price lists** load from a spreadsheet (CSV) in the background, and you're told which rows failed and why.
- **A weekly dashboard** for the manager: stock value, items below their reorder point, money in open orders and late deliveries.
- **Alerts** when stock falls low, an order is approved or a delivery is received.
- **Your company's data is yours alone.** Each company's data is kept apart in the database itself, and every change is recorded (who, what, when).

### Scope

| In scope | Out of scope (for now) |
|---|---|
| Setting up your company, your people and their roles | A till or point-of-sale integration (sales are recorded by hand or by import) |
| Loading your products, suppliers and current stock from your spreadsheets | Sending orders to suppliers automatically (you send the approved PO yourself) |
| Your reorder points and written reorder rules | Accounting, invoicing and supplier payments |
| Purchase orders, deliveries, stock counts and adjustments | Several warehouses or locations |
| The manager's dashboard and alerts | Barcode scanning and mobile apps of our own |
| Training your staff in one 45-minute session | Single sign-on with your own login system |
| Email support for the first month | A database of your own (available on the Enterprise option) |

### Timeline

| Week | What happens | What we need from you |
|---|---|---|
| 1 | Set up your company; load products, suppliers and stock | Your product list, supplier list and a recent stock count, as spreadsheets |
| 1 | Write your reorder rules into the playbook | 15 minutes with whoever orders today |
| 2 | Training session; you use it for real | Everyone who orders, receives or counts stock |
| 3 | Review: the five acceptance tests (section 5), fixes, go/no-go | 30 minutes with the owner |

---

## 3. Price, and the costs behind it

### What we propose

| Option | Monthly | Includes | Suits |
|---|---|---|---|
| **Pro** | **$29** | 5,000 assistant actions, 10,000 imported rows, up to 10 people | One shop, a few staff |
| **Team** | **$99** | 25,000 actions, 100,000 imported rows, up to 50 people | A distributor or several busy staff |
| **Enterprise** (contract) | **$249** | Team's limits, plus a database of your own (physically separate) | A customer whose contract requires it |
| **Setup** (one-off) | **$400** | Loading your data, writing your playbook, training, the review in week 3 | Everyone, in the first month |

**Sizing from their numbers.** Actions a month ≈ people who use it × about 15 actions each working day × 22 working days. For example, 4 people come to about 1,300 actions, which fits Pro, while 20 busy people come to about 6,600, which needs Team. Imported rows a month ≈ rows in their biggest spreadsheet × how often they load it. Choose the smallest plan that fits both numbers and the number of people, with room to grow.

| | Their number | Plan it fits |
|---|---|---|
| People | _to fill in_ | |
| Actions a month (estimate) | _to fill in_ | |
| Imported rows a month | _to fill in_ | |

**Is it worth it to them?** Hours a week saved × 4 weeks × what an hour of that person's time costs, compared with the monthly price. Use their own figures from the interview, not yours: _to fill in_.

**Recommendation for [business name]:** [Pro or Team], because [the sizing above]. A free plan (300 actions, 3 people, no imports) stays available for trying it out.

An "action" is one thing the assistant does for you, such as listing stock or creating an order. Looking up your plan or your own account is never counted. Payment is by card on Stripe's own page, monthly, and you can cancel any time; a cancelled company drops to the free plan's limits and keeps its data.

### What it costs us to run (checked 2026-12-11)

Prices are from [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Neon pricing](https://neon.com/pricing) and Stripe's standard US card fee; [BILLING.md](BILLING.md) has the working.

| Cost | Price | What it means per company |
|---|---|---|
| Cloudflare Workers Paid | $5 a month for the whole service (10M requests included) | Shared by every company: about $0.003 per 1,000 actions beyond that |
| Durable Objects, KV, D1, Hyperdrive, Queues | Inside Workers Paid's allowances at this size | An import of 5,000 rows is about 150 queue operations, out of 1M included |
| **Neon compute** | $0.106 per CU-hour; sleeps after 5 idle minutes | **The real cost.** Each burst of use wakes the database for at least 5 minutes (about $0.002). Busy all month: about $19 at 0.25 CU, at most about $77 at the 1 CU cap |
| Neon storage | $0.35 per GB-month | Cents: a small business's inventory is a few MB |
| Stripe | About 2.9% + $0.30 per charge | Taken from the price |
| A dedicated Neon project (Enterprise only) | Its own compute and storage, same rates | Up to about $77 more a month if kept busy at 1 CU |

### Why these numbers

The rule: **one company using its whole plan must never cost more than it pays.**

| Option | Worst case it can cost us | What we keep after Stripe's fee | Margin at worst case |
|---|---|---|---|
| Free | about $0.70 | $0 | −$0.70 (the cost of a trial) |
| Pro, $29 | about $19 | $27.86 | about $9 |
| Team, $99 | about $77 | $95.83 | about $19 |
| Enterprise, $249 | about $154 (Team's worst case plus its own database) | $241.48 | about $87 |

In practice a small shop uses a fraction of this, and several companies share the same awake time on the shared database, so the typical margin is far higher than the worst case. The service's only fixed cost is Workers Paid at $5 a month, so one Pro customer covers it.

The **setup fee** pays for about four hours of work: mapping their spreadsheets to the import format, the first imports and fixing failed rows, writing the playbook with them, and the training session. It is what makes the first month succeed, and it is quoted separately so the monthly price stays low.

---

## 4. Live demo notes

Run the demo on **staging**, following the three-minute demo script in [NOTES.md](NOTES.md), in the client they use (question 8). Then hand them the keyboard and let them ask their own questions.

**Before the demo:**

- [ ] Run `npm run evals:reset` so the Northwind sample is fresh, and put the eval company back on the **Free** plan if a test checkout moved it.
- [ ] Optional: load 10 to 20 of their real products as a CSV, after asking. Don't use real supplier prices if they'd rather you didn't.
- [ ] Sign in as the eval **manager** in one browser profile and the eval **staff** member in another, so you can show who may approve.
- [ ] Keep backup screenshots ready in case the connection fails.

**During the demo**, write down what they say and do, especially where they hesitate, frown or ask "can it…?". Their questions are the most useful notes.

| What you showed | What they said or did (their words) | Follow-up |
|---|---|---|
| (their own question, typed by them) | _to fill in_ | |
| "What's running low?" → stock table | _to fill in_ | |
| "What should we reorder?" → reorder form → draft PO | _to fill in_ | |
| Manager approves the PO (typing APPROVE) | _to fill in_ | |
| A delivery arrives part-complete | _to fill in_ | |
| Loading a stock count from a spreadsheet | _to fill in_ | |
| The manager's dashboard | _to fill in_ | |

**What they liked most:** _to fill in_

**What confused them or was missing:** _to fill in_

**Changes agreed** (each becomes an issue or a change before go-live): _to fill in_

---

## 5. Acceptance tests (in their words)

Write five tests with the client at the end of the demo, each a sentence they would say about their own shop. Ask: *"If this worked for you, what would you be able to do that you can't today?"* Write their answer down word for word, then agree together what "passed" means for it.

Good tests come from the interview: the problem from question 7, the approval rule from question 3, and the spreadsheets from question 5. Each test should be something they can try **themselves, unaided**, in a few minutes, with a clear yes or no. "It's easy to use" isn't a test. "My new staff member can find what's low without help" is.

Then let **them** try each one in the app while you watch without helping. If you have to explain what to type, note that: it counts against the test even if the result is right.

The suggestions below are only examples of the shape. Replace every one with the client's own sentence.

| # | Test, in the client's words | What counts as passed (agreed with them) | Steps they try | Result | Notes |
|---|---|---|---|---|---|
| 1 | [e.g. "When I ask what's low on a Monday morning, I see everything below its reorder point, worst first."] | [e.g. every item below its reorder point is listed, lowest first, in one answer] | Ask the assistant what's running low | _not tried yet_ | |
| 2 | [e.g. "My staff can draft an order for a supplier, but only I can approve it."] | [e.g. staff's approve attempt is refused; the manager's goes through after typing APPROVE] | Staff drafts and submits; staff tries to approve; manager approves | _not tried yet_ | |
| 3 | [e.g. "When half a delivery turns up, the rest stays on order and the stock goes up by what arrived."] | [e.g. on hand rises by exactly what arrived; the rest still shows as on order] | Receive part of an order | _not tried yet_ | |
| 4 | [e.g. "I can load our Friday count from the spreadsheet and see which lines didn't go in."] | [e.g. good rows are loaded; the bad row is listed with a reason they understand] | Import a stock count with one bad row | _not tried yet_ | |
| 5 | [e.g. "Nobody from another shop can ever see our stock or our supplier prices."] | [e.g. asking for another company's data returns nothing of theirs] | We show the isolation tests and a second company that sees nothing of theirs | _not tried yet_ | |

Mark each **passed** or **failed** after they try it. A failed test is written up under section 4's "Changes agreed", fixed and tried again, and its row keeps both results, for example "failed 2026-12-14, passed 2026-12-16 (import error message reworded)". Never change a failed result to passed without a retry.

**Result:** _[n] of 5 passed on [date]._ **Go-live decision:** _to fill in_

---

## Sign-off

- [ ] Discovery notes filled in from the real interview
- [ ] Proposal and price sent to the client on [date]
- [ ] Demo held on [date], feedback recorded
- [ ] Five acceptance tests tried by the client, results recorded
- [ ] The client's answer: _to fill in_
