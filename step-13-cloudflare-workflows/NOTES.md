# Step 13 notes

**Live MCP URL:** https://learn-mcp-step-13.osaid-mcpserver.workers.dev/mcp

The step 12 server, plus year-end sales reports built by a Cloudflare Workflow (`SalesReportWorkflow`, bound as `SALES_REPORT`, Workflow name `learn-mcp-step-13-sales-report`). `start_sales_report` records the report in Neon, starts a run whose ID is the report ID and answers at once. `get_report_status` reads the report from Neon, then adds what the Workflows engine says about the run. `approve_report` (admins only) sends the approval event the publish step waits for. Before publishing, the Workflow re-checks that the approver is still an admin and that the user who started the report is still a member.
