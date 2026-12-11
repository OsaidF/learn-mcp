import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import type { z } from "zod";

// One hook for the plumbing every widget needs, using only the standard
// MCP Apps API (@modelcontextprotocol/ext-apps), so the same widget works in
// Claude, ChatGPT and any other host that supports MCP Apps:
//
// - connect to the host (useApp), resizing the iframe to fit the content;
// - follow the host's theme, colours and fonts (useHostStyles);
// - receive the tool's arguments (ontoolinput) and its result (ontoolresult),
//   and check the result's structuredContent against the tool's own Zod
//   output schema, so a changed or cut-off payload shows a clear message
//   instead of a broken table.

export type ToolResultState<Output, Input> =
  | { status: "waiting"; input?: Input }
  // received counts results (1, 2, ...): a widget can key on it to start over
  // when the model calls the tool again and the host sends a new result.
  | { status: "ready"; input?: Input; data: Output; received: number }
  | { status: "error"; input?: Input; message: string };

export function useToolResult<Output, Input = Record<string, unknown>>(options: {
  name: string;
  output: z.ZodType<Output>;
  input?: z.ZodType<Input>;
}): { app: App | null; connectError: Error | null; state: ToolResultState<Output, Input> } {
  const [state, setState] = useState<ToolResultState<Output, Input>>({ status: "waiting" });
  const received = useRef(0);

  const { app, error } = useApp({
    appInfo: { name: options.name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Handlers go on before the app connects, so the first result isn't missed.
    onAppCreated: (created) => {
      created.ontoolinput = ({ arguments: args }) => {
        const parsed = options.input?.safeParse(args ?? {});
        setState((previous) => ({ ...previous, input: parsed?.success ? parsed.data : previous.input }));
      };
      created.ontoolresult = (result) => {
        received.current += 1;
        const count = received.current;
        setState((previous) => {
          if (result.isError) {
            // The tool's own error text is written for people and the model alike.
            const text = result.content?.find((block) => block.type === "text");
            return { status: "error", input: previous.input, message: text && "text" in text ? text.text : "The tool reported an error." };
          }
          const parsed = options.output.safeParse(result.structuredContent);
          return parsed.success
            ? { status: "ready", input: previous.input, data: parsed.data, received: count }
            : { status: "error", input: previous.input, message: "The result arrived in an unexpected shape, so it can't be shown here." };
        });
      };
    },
  });

  // Applies the host's CSS variables and fonts, and its light or dark theme.
  useHostStyles(app, app?.getHostContext());

  return { app, connectError: error, state };
}
