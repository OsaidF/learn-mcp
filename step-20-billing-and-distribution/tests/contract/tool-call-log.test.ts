import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool } from "../mcp";
import { type Connection, connect, connectTo } from "../oauth";

// Step 17: every tool call, through the real /mcp path, writes exactly one
// structured "tool call" line with the fields OBSERVABILITY.md queries on,
// whatever the outcome, and nothing personal.

type Line = Record<string, unknown> & { level: string; message: string };

function captureLines(): Line[] {
  const lines: Line[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      if (args.length === 1 && args[0] && typeof args[0] === "object") lines.push(args[0] as Line);
    });
  }
  return lines;
}

const toolCalls = (lines: Line[], tool: string) => lines.filter((l) => l.message === "tool call" && l.tool === tool);

let admin: Connection;
let member: Connection;

beforeAll(async () => {
  admin = await connect();
  const newcomer = await connect();
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), admin.orgId, newcomer.userId, Date.now())
    .run();
  member = await connectTo(newcomer, admin.orgId);
});

afterEach(() => vi.restoreAllMocks());

describe("the tool-call log line", () => {
  it("records a successful call with tool, user, company, duration and result, at info", async () => {
    const lines = captureLines();
    await callTool(admin.accessToken, "whoami");
    const [line, ...extra] = toolCalls(lines, "whoami");
    expect(extra).toHaveLength(0);
    expect(line).toMatchObject({ level: "info", tool: "whoami", userId: admin.userId, orgId: admin.orgId, role: "admin", result: "ok", errorType: null });
    expect(typeof line?.durationMs).toBe("number");
    expect(line?.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("records a refusal as a warning with errorType refused", async () => {
    const lines = captureLines();
    await callTool(member.accessToken, "list_company_members");
    expect(toolCalls(lines, "list_company_members")[0]).toMatchObject({ level: "warn", userId: member.userId, role: "member", result: "refused", errorType: "refused" });
  });

  it("records a tool's own error with errorType tool_error, keeping argument names but never their values", async () => {
    const lines = captureLines();
    await callTool(admin.accessToken, "remove_member", { email: admin.email });
    const line = toolCalls(lines, "remove_member")[0];
    expect(line).toMatchObject({ level: "warn", result: "error", errorType: "tool_error", argNames: ["email"] });
    expect(JSON.stringify(lines)).not.toContain(admin.email);
  });
});
