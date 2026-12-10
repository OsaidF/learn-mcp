// Polls this server's events the way an Events-capable client would, for
// clients with no Events support yet (MCP Inspector, Claude). It sends raw
// events/list and events/poll requests to the deployed /mcp endpoint with an
// access token you got by connecting MCP Inspector to it.
//
//   MCP_URL=https://<your worker>/mcp MCP_TOKEN=<access token> npm run events:poll
//   MCP_URL=... MCP_TOKEN=... npm run events:poll -- --from-start          every event still kept
//   MCP_URL=... MCP_TOKEN=... npm run events:poll -- --cursor <cursor>     only events after a cursor
//   MCP_URL=... MCP_TOKEN=... npm run events:poll -- --name sales.threshold_reached
//
// The token is read from the environment only: never written anywhere, never
// printed. It is a sign-in for your account, so close the terminal after.

const url = process.env.MCP_URL;
const token = process.env.MCP_TOKEN;
if (!url || !token) {
  console.error("Set MCP_URL (your Worker's /mcp URL) and MCP_TOKEN (an access token from MCP Inspector) first.");
  process.exit(1);
}

const args = process.argv.slice(2);
const option = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const name = option("--name") ?? "order.created";
// The server's cursor for position 0 is base64url("v1:0"): every event still kept.
const cursor = args.includes("--from-start") ? Buffer.from("v1:0").toString("base64url") : (option("--cursor") ?? null);

const VERSION = "2026-07-28";
let id = 1;

async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
  const response = await fetch(url!, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: id++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-poll-events", version: "1.0.0" },
          // Opting in to the Events extension for this request.
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
        },
      },
    }),
  });
  const raw = await response.text();
  if (response.status !== 200) throw new Error(`${method}: HTTP ${response.status} ${raw.slice(0, 300)}`);
  const data = raw.includes("data: ") ? raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : raw;
  const parsed = JSON.parse(data) as { result?: unknown; error?: unknown };
  if (parsed.error) throw new Error(`${method}: ${JSON.stringify(parsed.error)}`);
  return parsed.result;
}

const listed = (await rpc("events/list", {})) as { events: { name: string; delivery: string[] }[] };
console.log("events/list:", listed.events.map((e) => `${e.name} (${e.delivery.join(", ")})`).join("; "));

const polled = (await rpc("events/poll", { name, arguments: {}, cursor })) as {
  events: unknown[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
};
console.log(`events/poll ${name} from ${cursor === null ? "now" : cursor}:`);
console.log(JSON.stringify(polled, null, 2));
console.log(`\nNext time, to see only newer events:  npm run events:poll -- --name ${name} --cursor ${polled.cursor}`);

export {};
