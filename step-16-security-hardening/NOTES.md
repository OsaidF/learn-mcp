# Step 16 notes: Security hardening

Live server: https://learn-mcp-step-16.osaidfarooqui2016.workers.dev/mcp

## What I built

I hardened the step 15 sales server against the risks in my threat model, [SECURITY.md](SECURITY.md). It ranks 13 risks, and each row gives the fix and the test that proves it. The main changes:

- **Scoped tokens.** There are three scopes: `sales:read`, `sales:write` and `company:admin`. Each tool needs one of them. A token without the right scope gets a 403 that names the missing scope. Tokens for another audience or issuer, or expired ones, get a 401, and the token is never passed on to anything else.
- **Confirmations.** Eight destructive or irreversible tools ask the user to type a word (for example `UPDATE`, `PUBLISH` or the member's email) before acting. Claude shows this as an elicitation form. Clients without elicitation get a two-call fallback. The confirmation is sealed with HMAC, bound to the company, the user, the tool and the exact arguments, single use, and expires after 5 minutes.
- **Untrusted text.** Order notes, customer names, CSV fields and event payloads are data, never instructions. 17 tools mark them as untrusted in their results. Inputs refuse hidden and control characters, and the widgets no longer send stored text into the chat as the user.
- **Authority at run time.** Imports, report Workflows and event deliveries re-check the acting user's membership and role right before each action. Tests remove or demote a user mid-run.
- **Limits and audit.** Each user has per-minute limits on reads (120), searches (30), writes (20) and all requests (300, answered with HTTP 429). An append-only `audit_log` records every tool call: user, app, tool, time, outcome and argument names, never the values.
- **Secrets.** No secret appears in code, logs, errors or results (a test checks the real log lines). Section 8 of SECURITY.md says how to rotate each one.

## Choices I made

- **Self-approval of reports is allowed.** A small company may have only one admin, so an admin can approve a report they started. The confirmation form then says plainly that no second person has checked it.
- **The two-call fallback has a known limit.** The server can't tell whether the user or the model typed the word. The form (elicitation) is used whenever the client supports it.
- **Not built yet:** a second sign-in factor and single sign-on (planned for the enterprise tier), and per-company quotas (step 20).
- **Databases.** The retailer (enterprise tier) has its own `step-16` Neon branch, so these migrations don't touch the database step 15 is graded on.

## How to run it

```powershell
npm install
npm test          # every test, about 10 minutes, against my Neon test branches
npm run dev       # local server at http://localhost:8787/mcp
npm run deploy    # builds the widgets, then deploys learn-mcp-step-16
```

The deployed Worker needs two secrets, `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`, set with `npx wrangler secret put`.

All the tests are in `tests/`, and the cross-tenant suite is in `tests/tenancy/`. The last full run passed 490 of 491 tests. The one failure was a timeout when Neon closed a connection, and that file passes on its own. The tests written for SECURITY.md's risks are in `tests/risk-gaps.test.ts`.

## Screenshots

- `claude.png`: the server working in Claude, the injected-note test passing (the note is marked as untrusted data and no member was removed), and a confirmation form.
- `chatgpt.png`: the same in ChatGPT, with the two-call confirmation.
- A refused request: a wrong token gets a 401, and the cross-tenant tests pass.
