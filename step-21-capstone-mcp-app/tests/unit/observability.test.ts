import { afterEach, describe, expect, it, vi } from "vitest";
import { errorTypeOf } from "../../src/audit/audit";
import { log, logEvent, maskText, redact } from "../../src/observability/log";
import { sqlSummary, withSpan } from "../../src/observability/spans";

// Step 17: what a log line and a span may contain. These run without a
// database: they pin the redaction rules, so a later change that would start
// logging a token or an email fails here, in seconds.

afterEach(() => vi.restoreAllMocks());

const error = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

describe("redact: nothing secret or personal reaches a log line", () => {
  it("replaces the value of any field whose name looks secret, at any depth", () => {
    const out = redact({
      accessToken: "eyJhbGciOi.abc.def",
      nested: { password: "hunter2", clientSecret: "s3cr3t", headers: { Authorization: "Bearer xyz", cookie: "a=b" } },
      apiKey: "k",
      MIGRATION_DATABASE_URL: "postgres://u:p@h/db",
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    for (const value of ["eyJhbGciOi", "hunter2", "s3cr3t", "xyz", "a=b", "u:p@h"]) expect(text).not.toContain(value);
    expect(out.accessToken).toBe("[redacted]");
  });

  it("keeps IDs, counts and outcomes, and doesn't mistake ordinary names for secrets", () => {
    const fields = { tool: "list_recent_events", userId: "u1", orgId: "o1", durationMs: 12, result: "ok", passages: 3, inputTokens: 900, ok: true };
    expect(redact(fields)).toEqual(fields);
  });

  it("masks emails, bearer tokens, API keys and connection URLs inside any string", () => {
    const text = maskText("buyer@beanthere.coffee sent Bearer abc.def.ghi with sk-ant-api03-XYZ to postgresql://app:pw@ep-x.neon.tech/db");
    expect(text).toContain("b***@beanthere.coffee");
    expect(text).not.toMatch(/buyer@|abc\.def|XYZ|app:pw/);
  });

  it("masks an error's message and drops its stack and detail", () => {
    const failure = Object.assign(new Error("duplicate key for maya@example.com"), { detail: "Key (email)=(maya@example.com)" });
    expect(JSON.stringify(redact({ failure }))).not.toContain("maya@");
  });

  it("cuts long strings, long lists and deep objects", () => {
    expect((redact("x".repeat(2000)) as string).length).toBeLessThan(600);
    expect((redact(Array.from({ length: 100 }, (_, i) => i)) as unknown[]).length).toBe(21);
    expect(JSON.stringify(redact({ a: { b: { c: { d: { e: 1 } } } } }))).toContain("[too deep]");
  });
});

describe("logEvent: one JSON object per line", () => {
  it("passes ONE object with level and message, so Workers Logs indexes each field", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    log.info("tool call", { tool: "whoami", token: "t0k" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toEqual([{ level: "info", message: "tool call", tool: "whoami", token: "[redacted]" }]);
  });

  it("sends each level to the matching console method", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logEvent("warn", "w");
    logEvent("error", "e");
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ level: "warn", message: "w" });
    expect(err.mock.calls[0]?.[0]).toMatchObject({ level: "error", message: "e" });
  });
});

describe("errorTypeOf: a fixed word per kind of failure", () => {
  it.each([
    ["ok", { content: [] }, false, null],
    ["task", { resultType: "task" }, false, null],
    ["confirm_asked", { resultType: "input_required" }, false, null],
    ["refused", error("Forbidden (403): only the company's owner can..."), false, "refused"],
    ["rate_limited", error("Rate limit reached (429): ..."), false, "rate_limited"],
    ["error", error("Input validation error: Invalid arguments for tool list_recent_events"), false, "invalid_input"],
    ["error", error("The database didn't respond, so list_recent_events could not finish."), false, "storage_unavailable"],
    ["error", error("list_recent_events can't reach this company's database because this server isn't configured for it yet."), false, "not_configured"],
    ["error", error("The search model didn't respond, so list_recent_events could not finish."), false, "model_unavailable"],
    ["error", error("This company hasn't set its settings yet."), false, "tool_error"],
    ["error", undefined, true, "exception"],
  ] as const)("%s → %s", (outcome, result, thrown, expected) => {
    expect(errorTypeOf(outcome, result, thrown)).toBe(expected);
  });
});

describe("spans", () => {
  it("withSpan returns the work's result and rethrows its error unchanged", async () => {
    expect(await withSpan("test.ok", { "stockroom.org_id": "o1" }, async (span) => (span.setAttributes({ n: 1 }), 42))).toBe(42);
    const boom = Object.assign(new Error("boom"), { code: "57014" });
    await expect(withSpan("test.fail", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
  });

  it("records SQL text flattened and cut, never its parameters", () => {
    expect(sqlSummary("select *\n   from orders\n  where org_id = $1")).toBe("select * from orders where org_id = $1");
    expect(sqlSummary(`select ${"x, ".repeat(200)}1`).length).toBeLessThanOrEqual(301);
  });
});
