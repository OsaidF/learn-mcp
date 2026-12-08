# Step 14 notes

**Live MCP URL:** https://learn-mcp-step-14.osaidfarooqui2016.workers.dev/mcp

## Tasks extension: client support

From the [extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked on 2026-12-09:

| Client | Tasks (`io.modelcontextprotocol/tasks`) |
| --- | --- |
| Claude (web, claude.ai) | Supported |
| Claude Desktop | Not listed as supported |
| Claude Code | Supported |
| ChatGPT | Not listed as supported |
| MCP Inspector | Not listed as supported |
| MCPJam | Supported |

**What claude.ai actually sent (2026-12-09).** The server logs the capabilities each `generate_sales_report` call declares (`wrangler tail`). claude.ai in a browser sent per-request capabilities, said it can show forms, and listed only the MCP Apps extension (`io.modelcontextprotocol/ui`), not Tasks. So, despite the matrix, it got the fallback on this account: a 12-month report came back as a plain result, and an 18-month one asked for confirmation in chat (`needs_confirmation`), then started on the second call. Tasks is still rolling out (see the note in this step's README), so this should switch to a real task with no code change once claude.ai declares the extension.

**Does the server advertise Tasks? Yes.** On 2026-12-09 I ran the discovery test on its own (`npx vitest run test/sales-report-task.test.ts -t "server/discover"`). It signs in, asks the server what it supports (`server/discover`) the way a 2026-07-28 client does, and checks that `io.modelcontextprotocol/tasks` is in the list. It passed. So the server offers Tasks to any client that asks; claude.ai simply doesn't ask yet.

Where a client doesn't support Tasks, `generate_sales_report` answers with an ordinary result (the report ID and its status), and `get_report_status` and the TaskStatus widget follow the run. `start_sales_report` and `get_report_status` from step 13 still work as before.
