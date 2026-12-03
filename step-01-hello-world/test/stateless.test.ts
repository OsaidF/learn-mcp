import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Two kinds of client reach /mcp. Modern (2026-07-28) clients send the
// protocol version, method and capabilities with every request; there is no
// handshake and no session. Older (2025-era) clients are still served, through
// the handler's stateless legacy fallback. We test both: a McpServer shared
// across requests still passes the modern case (greet keeps no state), but
// fails the legacy one with 500s, so only both together catch it.
const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";

type Era = "modern" | "legacy";

function greetRequest(era: Era, id: number, name: string): Request {
  const params: Record<string, unknown> = { name: "greet", arguments: { name } };
  const headers: Record<string, string> = {
    // A real HTTP client always sends Host. A Request built in a test does
    // not, and createMcpHandler rejects requests without an allowed Host.
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN_VERSION : LEGACY_VERSION,
  };

  if (era === "modern") {
    // The 2026-07-28 spec requires these to match the JSON-RPC body.
    headers["Mcp-Method"] = "tools/call";
    headers["Mcp-Name"] = "greet";
    params._meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
    };
  }

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
  });
}

type GreetResponse = {
  jsonrpc: "2.0";
  id: number;
  result: {
    content: { type: string; text: string }[];
    structuredContent: { greeting: string };
    isError?: boolean;
  };
};

// The handler answers with plain JSON or with a short Server-Sent Events
// stream; read the JSON-RPC message out of either.
async function readMessage(response: Response): Promise<GreetResponse> {
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in event stream: ${text}`);
    return JSON.parse(data.slice("data: ".length)) as GreetResponse;
  }
  return JSON.parse(text) as GreetResponse;
}

describe("stateless /mcp", () => {
  it.each<Era>(["modern", "legacy"])(
    "answers 20 concurrent greet calls from %s clients, each with its own name",
    async (era) => {
      const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

      // Fire all 20 requests at once, so they overlap inside the same isolate.
      const responses = await Promise.all(
        names.map((name, i) => exports.default.fetch(greetRequest(era, i + 1, name))),
      );

      for (const [i, response] of responses.entries()) {
        const name = names[i]!;
        const expected = `Hello, ${name}! Welcome to Stockroom.`;
        expect(response.status, `request for ${name}`).toBe(200);

        // Each reply must belong to its own request: the right id and the right name.
        const body = await readMessage(response);
        expect(body.id).toBe(i + 1);
        expect(body.result.isError).toBeFalsy();
        expect(body.result.structuredContent.greeting).toBe(expected);
        expect(body.result.content[0]?.text).toBe(expected);
      }
    },
  );
});
