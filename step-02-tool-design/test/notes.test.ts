import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withStorageErrors } from "../src/tools/errors";

// Two kinds of client reach /mcp. Modern (2026-07-28) clients send the
// protocol version, method and capabilities with every request; there is no
// handshake and no session. Older (2025-era) clients are still served, through
// the handler's stateless legacy fallback. We test both.
const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";

type Era = "modern" | "legacy";

let nextId = 1;

function mcpRequest(era: Era, method: string, params: Record<string, unknown>): Request {
  const headers: Record<string, string> = {
    // A real HTTP client always sends Host. A Request built in a test does
    // not, and createMcpHandler rejects requests without an allowed Host.
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN_VERSION : LEGACY_VERSION,
  };
  const body: Record<string, unknown> = { ...params };

  if (era === "modern") {
    // The 2026-07-28 spec requires these to match the JSON-RPC body.
    headers["Mcp-Method"] = method;
    if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
    body._meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "notes-test", version: "1.0.0" },
    };
  }

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: body }),
  });
}

type ToolResult = {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// The handler answers with plain JSON or with a short Server-Sent Events
// stream; read the JSON-RPC message out of either.
async function readResult<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  const text = await response.text();
  let message: { result?: T; error?: unknown };
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in event stream: ${text}`);
    message = JSON.parse(data.slice("data: ".length));
  } else {
    message = JSON.parse(text);
  }
  if (!message.result) throw new Error(`Expected a result, got: ${text}`);
  return message.result;
}

async function callTool(era: Era, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await exports.default.fetch(mcpRequest(era, "tools/call", { name, arguments: args }));
  return readResult<ToolResult>(response);
}

type NoteSummary = { id: string; title: string; category: string; customer?: string; createdAt: string };

describe.each<Era>(["modern", "legacy"])("notes tools, %s clients", (era) => {
  it("lists exactly the four notes tools, with the right annotations", async () => {
    const response = await exports.default.fetch(mcpRequest(era, "tools/list", {}));
    const { tools } = await readResult<{
      tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    }>(response);

    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(byName.list_notes?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_note?.annotations?.readOnlyHint).toBe(true);
    expect(byName.delete_note?.annotations?.destructiveHint).toBe(true);
    // The write tools must not claim to be read-only.
    expect(byName.create_note?.annotations?.readOnlyHint).toBe(false);
    expect(byName.delete_note?.annotations?.readOnlyHint).toBe(false);
  });

  it("keeps notes in KV across requests: create, list, get, delete", async () => {
    // Fire 10 creates at once. Each is its own request and its own McpServer,
    // so they can only find each other's notes through KV.
    const titles = Array.from({ length: 10 }, (_, i) => `${era} note ${i + 1}`);
    const created = await Promise.all(
      titles.map((title) =>
        callTool(era, "create_note", {
          title,
          body: `Body of ${title}. Wants a price list on Friday.`,
          category: "call",
          customer: "Karachi Foods",
        }),
      ),
    );
    for (const result of created) expect(result.isError).toBeFalsy();
    const ids = created.map((result) => result.structuredContent?.id as string);
    expect(new Set(ids).size).toBe(10);
    // Every result carries both: structured data, and a text summary with the ID.
    for (const [i, result] of created.entries()) expect(result.content[0]?.text).toContain(ids[i]);

    // A later, separate request sees every note, in the data and in the text.
    const listed = await callTool(era, "list_notes", { limit: 50 });
    const notes = listed.structuredContent?.notes as NoteSummary[];
    for (const id of ids) {
      expect(notes.map((note) => note.id)).toContain(id);
      expect(listed.content[0]?.text).toContain(id);
    }

    // Newest first: createdAt never increases down the list.
    const times = notes.map((note) => note.createdAt);
    expect([...times].sort().reverse()).toEqual(times);

    const firstId = ids[0]!;
    const fetched = await callTool(era, "get_note", { id: firstId });
    expect(fetched.isError).toBeFalsy();
    expect(fetched.structuredContent).toMatchObject({
      id: firstId,
      title: titles[0],
      body: `Body of ${titles[0]}. Wants a price list on Friday.`,
      category: "call",
      customer: "Karachi Foods",
    });
    // A host that only reads the text still sees what the note says.
    expect(fetched.content[0]?.text).toContain("Wants a price list on Friday.");

    const deleted = await callTool(era, "delete_note", { id: firstId });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toEqual({ deletedId: firstId, title: titles[0] });

    // Gone, with an error the model can act on.
    const missing = await callTool(era, "get_note", { id: firstId });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("list_notes");
  });

  it("pages through notes with a cursor", async () => {
    for (let i = 0; i < 3; i++) {
      await callTool(era, "create_note", { title: `Paged ${i}`, body: "Text." });
    }
    const first = await callTool(era, "list_notes", { limit: 2 });
    expect((first.structuredContent?.notes as unknown[]).length).toBe(2);
    const cursor = first.structuredContent?.nextCursor;
    expect(typeof cursor).toBe("string");

    const second = await callTool(era, "list_notes", { limit: 2, cursor });
    expect(second.isError).toBeFalsy();
    expect((second.structuredContent?.notes as unknown[]).length).toBeGreaterThan(0);
  });

  // Each bad input must come back as a tool error (not a crash) whose message
  // names the field and says how to fix it, so the model can retry.
  it.each<[string, string, Record<string, unknown>, string]>([
    ["an unknown category", "create_note", { title: "T", body: "B", category: "random" }, "Pick general if none fits"],
    ["a blank title", "create_note", { title: "   ", body: "B" }, "can't be blank"],
    ["a missing title", "create_note", { body: "B" }, "This is required"],
    ["a title that is too long", "create_note", { title: "x".repeat(150), body: "B" }, "Shorten it"],
    ["a body that is too long", "create_note", { title: "T", body: "x".repeat(2001) }, "save it as two notes"],
    ["a malformed ID", "delete_note", { id: "not-an-id" }, "call list_notes and copy the ID"],
    ["a limit above 50", "list_notes", { limit: 500 }, "<=50"],
  ])("rejects %s with advice", async (_label, tool, args, advice) => {
    const result = await callTool(era, tool, args);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(advice);
  });

  it("refuses to delete a note that doesn't exist", async () => {
    const result = await callTool(era, "delete_note", { id: "8233541201234-1a2b3c4d" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("nothing was deleted");
    expect(result.content[0]?.text).toContain("list_notes");
  });

  it("doesn't answer a made-up cursor with 'no notes'", async () => {
    await callTool(era, "create_note", { title: "Exists", body: "Text." });
    const result = await callTool(era, "list_notes", { cursor: "made-up-cursor" });
    // Local KV returns an empty page, production KV may fail: either way the
    // model is told to start again, never that there are no notes.
    expect(result.content[0]?.text).toContain("without a cursor");
    expect(result.content[0]?.text).not.toContain("There are no notes");
  });

  it("reports a damaged note clearly, without dumping internals, and can still delete it", async () => {
    const id = era === "modern" ? "8233541201234-deadbeef" : "8233541201234-deadbee0";
    await env.NOTES.put(`note:${id}`, '{"broken":true}');

    const fetched = await callTool(era, "get_note", { id });
    expect(fetched.isError).toBe(true);
    expect(fetched.content[0]?.text).toContain("damaged");
    expect(fetched.content[0]?.text).toContain("delete_note");
    expect(fetched.content[0]?.text).not.toContain("invalid_type");

    const deleted = await callTool(era, "delete_note", { id });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toEqual({ deletedId: id, title: "(unreadable note)" });
  });
});

describe("withStorageErrors", () => {
  it("turns an unexpected failure into a recoverable error without leaking it", async () => {
    const result = await withStorageErrors("create_note", "Call list_notes to check.", async () => {
      throw new Error("KV internal: connection reset at 10.0.0.1");
    });
    expect(result).toMatchObject({ isError: true });
    const text = (result as ToolResult).content[0]?.text ?? "";
    expect(text).toContain("create_note could not finish");
    expect(text).toContain("Call list_notes to check.");
    expect(text).not.toContain("10.0.0.1");
  });
});
