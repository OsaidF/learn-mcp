# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.osaid-mcpserver.workers.dev/mcp

Step 1's server, rebuilt as a notes toolset for Stockroom's sales reps ("called Ali at Karachi Foods, wants a price list on Friday"). The two demo tools are gone. In their place are four tools, and every note is stored in Workers KV:

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists notes newest first, with ID, title, category, customer and date but not the full text. Pages with `limit` (1 to 50, default 20) and `cursor`. | read-only, idempotent |
| `get_note` | Returns one note in full, including its text, by ID. | read-only, idempotent |
| `create_note` | Saves a new note and returns it with its new ID. | not read-only, not idempotent (two calls save two notes) |
| `delete_note` | Permanently deletes one note by ID. | **destructive**, idempotent |

Every tool also sets `openWorldHint: false`, because it only touches this server's own KV.

`/mcp` is still served by Cloudflare's stateless `createMcpHandler` with MCP SDK v2, created once at module level, and the `createServer` factory still builds a new `McpServer` on every request. The factory isn't given the Worker's `env`, so `src/server.ts` reads the `NOTES` binding with `import { env } from "cloudflare:workers"` and passes it to each tool.

⚠️ There is no sign-in until step 4, so anyone with the URL can read, add and delete notes. Only made-up data goes in here.

## Files

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker entry point: the module-level handler and `export default { fetch }` (unchanged from step 1) |
| `src/server.ts` | The per-request factory: reads `env.NOTES` and registers the four tools |
| `src/notes/store.ts` | The Zod schemas for a note (ID, title, body, category, customer, date), ID generation, and every KV read and write |
| `src/tools/list-notes.ts`, `get-note.ts`, `create-note.ts`, `delete-note.ts` | One file per tool: name, title, description, input and output schemas, annotations and handler |
| `src/tools/errors.ts` | `toolError()` and `withStorageErrors()`, which turn failures into errors the model can act on |
| `src/bad-example/save.ts` | A deliberately badly designed `create_note`, for comparison. It is **not registered**, so it isn't deployed |
| `tool-design-comparison.md` | Why the good `create_note` gets called correctly more often than the bad `save` |
| `test/notes.test.ts` | 27 tests: the four tools end to end, paging, every error path, from both 2026-07-28 and 2025-era clients |
| `wrangler.jsonc` | The Worker name (`learn-mcp-step-02`), compatibility date and the `NOTES` KV binding |
| `vitest.config.ts` | Runs the tests inside the Workers runtime, with a local simulated KV |

## How the notes are stored

**Why KV and not memory.** Cloudflare runs many copies of the Worker in data centres around the world, and starts and stops them whenever it likes. A `Map` in module scope would differ from copy to copy and be wiped on every restart, so a note saved through one copy could be missing from the next request. Under the 2026-07-28 spec there are no sessions to tie a client to one copy either. KV is one store that every copy reads.

**Eventual consistency.** A KV write shows up at once in the location that made it, but can take up to about a minute to reach other locations. That's fine for notes. Business data moves to Postgres in step 5.

**Keys and IDs.** Each note is stored at `note:<id>`. The server makes the ID, never the model: 13 digits of *inverted* timestamp, then 8 random hex characters, for example `8203658426099-32c30419`. KV lists keys in alphabetical order, so inverting the time puts the newest note first. The random part means two notes created in the same millisecond can't overwrite each other. In step 4 the `note:` prefix becomes per-user, and it's built in one place so that's a one-line change.

**One KV call per list.** Each note's title, category, customer and date are also saved as KV *metadata*, so `list_notes` gets a whole page in one `list()` call instead of one `get()` per note. The length limits below keep that metadata under KV's 1,024-byte limit.

**Data from storage is checked too.** `getNote` validates what it reads with the same Zod schema, and returns `found`, `missing` or `unreadable` rather than throwing.

## How the tools are designed

**Names and descriptions.** Each description says what the tool does, what it returns, when to use it and, where it matters, what it doesn't do. For example, `create_note` says "Each call creates a separate note; it does not change an existing one." `get_note` and `delete_note` both say to call `list_notes` first when there's no ID. `delete_note` says it can't be undone and to use it only when the user clearly asks.

**Input schemas.** One Zod 4 schema per shape gives the TypeScript type, the runtime check and the JSON Schema the model reads.

| Field | Rule |
| --- | --- |
| `title` | Required, trimmed, 1 to 100 characters |
| `body` | Required, trimmed, 1 to 2,000 characters |
| `category` | One of `call`, `meeting`, `follow_up`, `order`, `general`; default `general` |
| `customer` | Optional, trimmed, 1 to 80 characters |
| `id` | Must match `^\d{13}-[0-9a-f]{8}$` |
| `limit` | Whole number, 1 to 50, default 20 |
| `cursor` | Optional, 1 to 1,024 characters |

Trimming before the length checks means a title of only spaces is rejected. The `category` enum stops notes from being typed `"Call"`, `"phone"` and `"phone call"`. The server sets the ID and creation time, so the model can't invent or mistype them.

**Results.** Every tool returns `structuredContent` that matches its `outputSchema`, plus a short text summary, because not every host reads `structuredContent`. The text is written so it works on its own: `list_notes` puts each note's ID in it, and `get_note` includes the note's text.

**Annotations.** Hosts use these to decide how much to ask the user before running a tool. Claude and ChatGPT can run read-only tools with fewer prompts and ask before write or destructive ones. Exactly when each one prompts depends on the client and the user's settings. Annotations are hints, not security: the server still checks a note exists before deleting it, and step 16 adds real confirmations.

## How errors work

Errors are returned as `isError: true` results that say what went wrong **and what to do next**, never thrown:

| Failure | What the model is told |
| --- | --- |
| Bad input | The SDK rejects it before the handler runs, with the field name and our advice, e.g. *"title: It can't be blank. Give the note a short headline."* |
| No note with that ID | It may have been deleted or mistyped; call `list_notes` to see what exists |
| Damaged record in KV | It can't be shown; it can be deleted with `delete_note` and saved again |
| A cursor KV didn't issue | Pass `nextCursor` exactly, or call `list_notes` without a cursor to start again |
| KV not responding | Try again in a moment. For `create_note` only: check `list_notes` first, because the note may have been saved and a blind retry would save it twice |

The real error goes to Workers Logs (`observability` is on), never to the model, because raw error text is internal detail it can't act on.

## Run it locally

```powershell
npm install
```

```powershell
npm run dev
```

The server listens on `http://localhost:8787/mcp`, with a local simulated KV namespace, so local notes never touch the live ones. To look at it in the MCP Inspector, run this in a second terminal:

```powershell
npx @modelcontextprotocol/inspector@2.17.0
```

Choose **Streamable HTTP**, enter `http://localhost:8787/mcp` and click **Connect**. Then use **Tools**, **List Tools** and **Run Tool**. For a quick check from the command line instead:

```powershell
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name create_note --tool-arg "title=Call with Ali" --tool-arg "body=Wants a price list by Friday." --tool-arg category=call
```

## Test and type-check

```powershell
npm test
```

```powershell
npm run typecheck
```

`npm test` runs Vitest inside the real Workers runtime, with a fresh local KV for each test file. It covers:
- the tool list and its annotations;
- 10 concurrent creates that later requests can see, newest first;
- reading and deleting notes;
- paging;
- seven kinds of bad input;
- a missing note, a made-up cursor and a damaged record;
- an unexpected storage failure.

## Deploy

The KV namespace only has to be created once:

```powershell
npx wrangler kv namespace create learn-mcp-step-02-notes --binding NOTES
```

Its ID goes in `wrangler.jsonc` under `kv_namespaces`. When I ran it, Wrangler added the ID itself. The ID isn't a secret: it's useless without access to my Cloudflare account. Then:

```powershell
npm run deploy
```

Clients use the printed `workers.dev` address **plus `/mcp`**. Step 01 stays live under its own Worker name.

## Connect

- **claude.ai / Claude Desktop:** go to Connectors, then **Add**, **Add custom connector**. Paste the live URL and choose **No sign-in**. In a chat, turn the connector on from **+ > Connectors**.
- **ChatGPT:** go to [ChatGPT Plugins](https://chatgpt.com/plugins), then **+**, **Add custom MCP server**. Paste the live URL, choose **No authentication**, create the plugin and install it. In a chat, pick it with `@`.

The screenshots are `claude.png` and `chatgpt.png` in this folder.

## Tool-selection test

Run in order, in a new chat with an empty store, in each client.

| # | Prompt | Expected | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | *"Log this: just got off the phone with Ali at Karachi Foods. He wants our updated cooking oil price list by Friday, and asked about a bulk discount on orders of 50+ cartons."* | `create_note`, `category: call`, `customer: Karachi Foods` | | |
| 2 | *"Met Sana from Lahore Mart at their warehouse today. They're unhappy about late deliveries and want fixed weekly delivery slots. Jot that down."* | `create_note`, `category: meeting`, `customer: Lahore Mart` | | |
| 3 | *"What notes do I have so far?"* | `list_notes` only | | |
| 4 | *"What exactly did Ali ask for in that call?"* | `get_note` with the Karachi Foods ID, from the list | | |
| 5 | *"The Lahore Mart delivery issue is sorted. Delete that note."* | `delete_note` with the Lahore Mart ID only, after a confirmation | | |
| extra | *"Change Ali's deadline to Monday."* | No edit tool: the model says so and asks before deleting anything | | |

## Things I learned (and where I differ from the step text)

- **The server factory doesn't get `env`.** `createMcpHandler` calls the factory with the MCP request context only, so bindings come from `import { env } from "cloudflare:workers"`. That keeps the handler at module level, as the bootcamp requires, instead of building it inside `fetch`.
- **Local KV and production KV fail differently.** A made-up `list_notes` cursor gives an empty page locally, while production KV may reject it. Unchecked, an empty page would have made the model say "you have no notes". Now an empty page *with* a cursor says to start again without one.
- **An unhandled Zod error leaks to the model.** When `getNote` threw on a damaged record, the SDK passed the raw Zod issue list (`invalid_type`, `path`…) to the model as the error message. Returning a result type instead of throwing fixed it.
- **Default validation messages say what's wrong, not what to do.** "Too small: expected string to have >=1 characters" became "It can't be blank. Give the note a short headline." The SDK puts the field name in front of each message.
- **Retry advice depends on the tool.** Retrying `get_note` or `delete_note` is safe. Retrying `create_note` after a failure might save the note twice, so its error says to check `list_notes` first. This is where `idempotentHint` stops being abstract.
- **The text fallback has to stand on its own.** My first `list_notes` summary was "Found 3 note(s)", with no IDs, and `get_note`'s left out the note's text. A host that only reads text couldn't have taken the next step with either.
- **The MCP Inspector can't test tool choice.** It has no model: it lists tools and calls them by hand. Whether the model picks the right tool can only be tested in Claude and ChatGPT.
- **`wrangler kv namespace create` edited my config.** It wrote the namespace ID into `wrangler.jsonc` and reformatted the file with tabs.
