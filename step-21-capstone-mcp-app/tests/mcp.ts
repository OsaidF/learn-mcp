import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { MCP_URL } from "./oauth";

// A minimal MCP client for tests: JSON-RPC over POST /mcp with a bearer token.

let nextId = 1;

export type ToolResult = {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export async function rpc<T>(
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<{ result?: T; error?: { message: string } }> {
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  expect(response.status).toBe(200);
  const raw = await response.text();
  const data = raw.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? raw;
  return JSON.parse(data);
}

export async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { result, error } = await rpc<ToolResult>(token, "tools/call", { name, arguments: args });
  if (!result) throw new Error(`no result from ${name}: ${error?.message}`);
  return result;
}

/**
 * A JSON-RPC call that reports the HTTP status instead of asserting 200,
 * because a request refused before any MCP code runs (removed member, company
 * not set up) is a 403 with no result.
 */
export async function rpcWithStatus<T>(
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<{ status: number; text: string; result?: T }> {
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  const text = await response.text();
  if (response.status !== 200) return { status: response.status, text };
  const data = text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text;
  return { status: 200, text, result: (JSON.parse(data) as { result?: T }).result };
}

/**
 * A JSON-RPC call in the 2026-07-28 protocol, where there is no initialize
 * handshake: every request names its protocol version (header and _meta) and
 * carries the client's info and capabilities. Results then include the
 * caching fields (ttlMs, cacheScope) and server/discover exists.
 */
export async function rpc2026<T>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  // The client's capabilities for this request, e.g. { extensions: { "io.modelcontextprotocol/tasks": {} } }.
  clientCapabilities: Record<string, unknown> = {},
): Promise<{ result?: T; error?: { code: number; message: string } }> {
  const version = "2026-07-28";
  // ...and, for a call on one named thing, its name, URI or task ID (Mcp-Name).
  const name =
    method === "tools/call" || method === "prompts/get" ? params.name : method.startsWith("resources/") ? params.uri : method.startsWith("tasks/") ? params.taskId : undefined;
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": version,
        // 2026-07-28 repeats the method in a header, so proxies can route without reading the body.
        "Mcp-Method": method,
        ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-tests", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          },
        },
      }),
    }),
  );
  const raw = await response.text();
  expect(response.status, raw).toBe(200);
  // A stream only when the server says so: a JSON answer may itself contain "data: " in its text.
  const streamed = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  const data = streamed ? raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : raw;
  return JSON.parse(data);
}

/** tools/call with the HTTP status; see rpcWithStatus. */
export function callWithStatus(token: string, name: string, args: Record<string, unknown> = {}) {
  return rpcWithStatus<ToolResult>(token, "tools/call", { name, arguments: args });
}

/** The confirmation_token and the word a "Not done yet" reply asks for (the two-call fallback, step 16). */
export function confirmationAsked(result: ToolResult): { token: string; word: string } | null {
  const text = result.content[0]?.text ?? "";
  if (!result.isError || !text.startsWith("Not done yet")) return null;
  const token = /confirmation_token: "([^"]+)"/.exec(text)?.[1];
  const word = /ask them to type (\S+) to confirm/.exec(text)?.[1];
  return token && word ? { token, word } : null;
}

/**
 * tools/call for a tool that asks the user to confirm (step 16): if it answers
 * "Not done yet", plays the user who types the word and sends the token back,
 * exactly as a client without elicitation would. Any other answer (a refusal
 * before the confirmation, a validation error) is returned as it is.
 */
export async function callConfirmed(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const first = await callTool(token, name, args);
  const asked = confirmationAsked(first);
  if (!asked) return first;
  return callTool(token, name, { ...args, confirmation_token: asked.token, confirm_text: asked.word });
}
