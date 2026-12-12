import { act } from "@testing-library/react";
import { useState } from "react";
import { vi } from "vitest";

// A fake MCP Apps host for the widget tests (step 17). The widgets talk to the
// host only through @modelcontextprotocol/ext-apps/react (useApp and
// useHostStyles), so each test file swaps that module for this one:
//
//   vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);
//
// Then the test plays the host: it sends the tool's arguments and result, as
// Claude or ChatGPT would, and checks what the widget shows and what it asks
// the host to do (call a tool, send a message, update the model's context).

type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean; [key: string]: unknown };

export type FakeApp = {
  callServerTool: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  updateModelContext: ReturnType<typeof vi.fn>;
  openLink: ReturnType<typeof vi.fn>;
  getHostContext: () => { theme: "light" | "dark" };
  ontoolinput?: (params: { arguments?: Record<string, unknown> }) => void;
  ontoolresult?: (result: ToolResult) => void;
};

let current: FakeApp | null = null;

function newApp(): FakeApp {
  return {
    callServerTool: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue({}),
    updateModelContext: vi.fn().mockResolvedValue({}),
    openLink: vi.fn().mockResolvedValue({}),
    getHostContext: () => ({ theme: "dark" }),
  };
}

/** Stands in for @modelcontextprotocol/ext-apps/react. */
export const extApps = {
  useApp(options: { onAppCreated?: (app: FakeApp) => void }) {
    // Created once per mounted widget, with its handlers set before any result arrives, like the real hook.
    const [app] = useState(() => {
      const created = newApp();
      options.onAppCreated?.(created);
      current = created;
      return created;
    });
    return { app, isConnected: true, error: null };
  },
  // Records which app the widget asked to style, so a test can check theming is wired.
  useHostStyles: vi.fn(),
};

/** The app the last rendered widget connected with. */
export function hostApp(): FakeApp {
  if (!current) throw new Error("No widget has connected yet: render one first.");
  return current;
}

/** The host sends the tool's arguments (ontoolinput). */
export function sendInput(args: Record<string, unknown>) {
  act(() => hostApp().ontoolinput?.({ arguments: args }));
}

/** The host sends the tool's result (ontoolresult). */
export function sendResult(result: ToolResult) {
  act(() => hostApp().ontoolresult?.(result));
}

/** A successful tool result with the given structuredContent. */
export const ok = (structuredContent: unknown): ToolResult => ({ content: [{ type: "text", text: "done" }], structuredContent });
/** A tool error, as the server returns it. */
export const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
