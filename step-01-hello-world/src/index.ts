import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per Worker isolate. The handler holds no request data: it calls
// the createServer factory on every request to build a fresh McpServer.
// The route defaults to /mcp; it is spelled out here so it is easy to find.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Export an object with fetch(), not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
