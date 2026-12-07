import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth/auth";
import { protectMcp } from "./auth/identity";
import { consentPage, invitePage, selectCompanyPage, signInPage } from "./auth/pages";
import { consumeOrderImports } from "./import/consumer";
import { createServer } from "./server";

// Durable Object classes must be exported from the Worker's main module, so
// the runtime can find the class named in wrangler.jsonc (durable_objects,
// exports). The /mcp handler below stays stateless: tools reach a user's
// object through the USER_STATE binding (src/state/user-state-stub.ts).
export { UserState } from "./state/user-state";
// The same goes for Workflow classes (wrangler.jsonc, workflows). Tools start
// and follow its runs through the SALES_REPORT binding (src/tools/sales-report.ts).
export { SalesReportWorkflow } from "./reports/workflow";

// Created once per Worker isolate. The handler holds no request data: it calls
// the createServer factory on every request to build a fresh McpServer.
// The route defaults to /mcp; it is spelled out here so it is easy to find.
const handler = createMcpHandler(() => createServer(), { route: "/mcp" });

// One Worker plays two parts:
// - the OAuth authorization server (Better Auth): /api/auth/*, the discovery
//   documents under /.well-known/, and the sign-in pages;
// - the MCP server (the resource the tokens are for): /mcp, which answers 401
//   with a pointer to the discovery document until the client has a token.
//
// Discovery, in the order a client follows it:
//   1. /.well-known/oauth-protected-resource/mcp (RFC 9728): "this resource is
//      protected by the authorization server <BETTER_AUTH_URL>/api/auth".
//   2. /.well-known/oauth-authorization-server/api/auth (RFC 8414): where to
//      authorize, get tokens and register, and that CIMD is supported.
// Better Auth's mcp() plugin answers both when the request reaches its handler,
// so every /.well-known/ path goes there.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      // A browser's CORS preflight carries no token by design; the handler
      // answers it without running any MCP code.
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      // Everything else needs a valid token (src/auth/identity.ts). The
      // tenant context (src/tenant/context.ts) travels to the handlers inside the SDK's authInfo;
      // handler.fetch keeps the same Host and Origin checks as handler().
      return protectMcp(env, (verified, authInfo) => handler.fetch(verified, { authInfo }))(request);
    }

    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth(env).handler(request);
    }

    if (request.method === "GET" && (pathname === "/sign-in" || pathname === "/consent" || pathname === "/select-company" || pathname === "/invite")) {
      // A fresh nonce per page lets only that page's own script run (CSP).
      const nonce = crypto.randomUUID();
      if (pathname === "/sign-in") return signInPage(nonce);
      const auth = getAuth(env);
      if (pathname === "/consent") return consentPage(auth, env.AUTH_DB, request, nonce);
      if (pathname === "/invite") return invitePage(auth, env.AUTH_DB, request, nonce);
      return selectCompanyPage(auth, env.AUTH_DB, request, nonce);
    }

    return new Response("Not found", { status: 404 });
  },

  // The queue consumer (step 12): Cloudflare calls this with batches of
  // messages from order-imports, which bulk_import_orders put there. Each
  // message is acked or retried on its own (src/import/consumer.ts).
  async queue(batch, env) {
    await consumeOrderImports(batch.messages, env.AUTH_DB);
  },
} satisfies ExportedHandler<Env>;
