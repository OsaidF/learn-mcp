import { createMcpHandler } from "agents/mcp/server";
import { noteUri } from "./notes/store";
import { createServer } from "./server";

// Created once per Worker isolate. The handler holds no request data: it calls
// the createServer factory on every request to build a fresh McpServer.
// The route defaults to /mcp; it is spelled out here so it is easy to find.
//
// The factory also hands the tools a way to announce changes. handler.notify
// publishes on the handler's event bus, which by default lives in this
// isolate's memory: only clients with an open subscriptions/listen stream on
// this same isolate receive the notification. That's acceptable for a hint
// like "the list changed", because clients re-list anyway and KV stays the
// source of truth. A bus shared across isolates needs Durable Objects (step 11).
const handler = createMcpHandler(
  () =>
    createServer({
      listChanged: () => handler.notify.resourcesChanged(),
      noteChanged: (id) => handler.notify.resourceUpdated(noteUri(id)),
    }),
  { route: "/mcp" },
);

// Export an object with fetch(), not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
