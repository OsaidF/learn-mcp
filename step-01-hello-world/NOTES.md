# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.osaid-mcpserver.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers, with two read-only tools:

- `greet`: takes a required `name` and returns a friendly greeting.
- `get_time`: takes an optional IANA `timezone` (UTC if left out) and returns the current time. An unknown zone returns a clear `isError` result.

`/mcp` is served by Cloudflare's stateless `createMcpHandler` with MCP SDK v2. The handler is created once at module level. On every request it calls the `createServer` factory (`src/server.ts`), which builds a new `McpServer` and registers the tools, so nothing about a request is kept in memory.

## Files

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker entry point: the module-level handler and `export default { fetch }` |
| `src/server.ts` | The per-request factory that builds the server and registers the tools |
| `src/tools/*.ts` | One file per tool, each with Zod input and output schemas |
| `test/stateless.test.ts` | 20 concurrent `greet` calls, from both 2026-07-28 and 2025-era clients |
| `wrangler.jsonc` | The Worker's name, entry point and compatibility date |
| `vitest.config.ts` | Runs the tests inside the Workers runtime |

## Run it locally

```powershell
npm install
npm run dev
```

The server listens on `http://localhost:8787/mcp`. To look at it in the MCP Inspector, run this in a second terminal:

```powershell
npx @modelcontextprotocol/inspector@2.17.0
```

Choose **Streamable HTTP**, enter `http://localhost:8787/mcp` and click **Connect**. Then use **Tools**, **List Tools** and **Run Tool**. For a quick check from the command line instead:

```powershell
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Amina
```

## Test and type-check

```powershell
npm test
```

```powershell
npm run typecheck
```

`npm test` runs Vitest inside the real Workers runtime. `npm run typecheck` regenerates `worker-configuration.d.ts` with `wrangler types` and then runs `tsc`, which only type-checks (Wrangler does the bundling).

## Deploy

```powershell
npx wrangler login
```

```powershell
npm run deploy
```

Clients use the printed `workers.dev` address **plus `/mcp`**. The bare address returns 404.

## Connect

- **claude.ai / Claude Desktop:** go to Connectors, then **Add**, **Add custom connector**. Paste the live URL and choose **No sign-in**. In a chat, turn the connector on from **+ > Connectors**.
- **ChatGPT:** go to [ChatGPT Plugins](https://chatgpt.com/plugins), then **+**, **Add custom MCP server**. Paste the live URL, choose **No authentication**, create the plugin and install it. In a chat, pick it with `@`.

Test prompt: *"Use the greet tool to greet Amina."* The screenshots are `claude.png` and `chatgpt.png` in this folder.

## Things I learned (and where I differ from the step text)

- **Compatibility date is `2026-12-01`, not the day I built it.** `wrangler dev` rejected `2026-12-04` as being in the future. The date is checked in UTC and against the installed runtime (workerd 1.20261201). It's still after 2026-08-04, so Node.js compatibility is on without the `nodejs_compat` flag.
- **The Workers test pool is now `@cloudflare/vitest-plugin`.** `@cloudflare/vitest-pool-workers` is deprecated and only supports Vitest 4, so I used its renamed successor with Vitest 5.
- **Test requests need a `Host` header.** `createMcpHandler` checks `Host`, not the URL. A `Request` built in a test has none, so the test sets `Host: localhost`.
- **2026-07-28 requests carry extra headers.** Raw requests must send `Mcp-Method`, plus `Mcp-Name` for `tools/call`, matching the JSON body. The Inspector and the clients add these themselves.
- **Why the server is built per request.** I tried returning one shared `McpServer` from the factory. Modern requests still passed, but 20 concurrent 2025-era requests gave 1 success and 19 `500` errors. A shared server would also hold the first caller's identity once auth arrives in step 4.
