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
  const data = raw.includes("data: ") ? raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : raw;
  return JSON.parse(data);
}

export async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { result, error } = await rpc<ToolResult>(token, "tools/call", { name, arguments: args });
  if (!result) throw new Error(`no result from ${name}: ${error?.message}`);
  return result;
}
