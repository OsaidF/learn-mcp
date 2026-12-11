import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth/auth";
import { protectMcp } from "./auth/identity";
import { consentPage, invitePage, selectCompanyPage, signInPage } from "./auth/pages";
import { billingDonePage, plansPage } from "./billing/pages";
import { handleStripeWebhook } from "./billing/webhook";
import { consumeEvents } from "./events/consumer";
import { pruneEvents } from "./events/prune";
import { consumeOrderImports } from "./import/consumer";
import { withSpan } from "./observability/spans";
import { createServer } from "./server";
import { log } from "./observability/log";
import { queueKind } from "./queues";

// Durable Object classes must be exported from the Worker's main module, so
// the runtime can find the class named in wrangler.jsonc (durable_objects,
// exports). The /mcp handler below stays stateless: tools reach a user's
// object through the USER_STATE binding (src/state/user-state-stub.ts).
export { UserState } from "./state/user-state";
// Step 20: each company's plan copy and monthly usage (src/billing/company-usage.ts).
export { CompanyUsage } from "./billing/company-usage";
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
/**
 * One log line per /mcp request: the JSON-RPC method, the client's name and
 * protocol version, and whether it says it supports the Events extension.
 * Never the params or the token. With `wrangler tail` this shows what a client
 * such as ChatGPT actually sends, e.g. whether it ever calls events/subscribe.
 */
async function logMcpRequest(request: Request): Promise<void> {
  if (request.method !== "POST") return;
  // Large bodies (a bulk import's CSV) aren't worth parsing just for a log line.
  if (Number(request.headers.get("content-length") ?? 0) > 64_000) return;
  try {
    const body = (await request.clone().json()) as {
      method?: string;
      params?: { clientInfo?: { name?: string }; capabilities?: { extensions?: object }; _meta?: Record<string, unknown> };
    };
    const meta = body.params?._meta ?? {};
    const clientInfo = (meta["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined) ?? body.params?.clientInfo;
    // 2026-07-28 clients declare capabilities per request in _meta; older ones once, in initialize.
    const capabilities =
      (meta["io.modelcontextprotocol/clientCapabilities"] as { extensions?: object } | undefined) ?? body.params?.capabilities;
    log.info("mcp: request", {
      method: body.method ?? request.headers.get("Mcp-Method") ?? "(none)",
      client: clientInfo?.name,
      protocolVersion: request.headers.get("MCP-Protocol-Version") ?? undefined,
      eventsCapable: Boolean(capabilities?.extensions && "io.modelcontextprotocol/events" in capabilities.extensions),
    });
  } catch {
    // Not JSON, or a batch: the handler answers it; nothing to log.
  }
}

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
      await logMcpRequest(request);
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

    // Step 20: Stripe's signed webhook (src/billing/webhook.ts), outside the
    // /mcp token check: its signature is what proves it came from Stripe.
    if (pathname === "/stripe/webhook") return handleStripeWebhook(request, env);
    // The public plans page, and where Stripe sends the user back to. No payment here.
    if (request.method === "GET" && pathname === "/plans") return plansPage();
    if (request.method === "GET" && pathname === "/billing/done") return billingDonePage(request);

    return new Response("Not found", { status: 404 });
  },

  // The queue consumers. One Worker consumes two queues, so each batch goes
  // to its own consumer by the queue it came from, matched by the end of the
  // queue's name (src/queues.ts), because each environment has its own queues.
  // Each message is acked or retried on its own.
  // - order-imports (step 12): rows bulk_import_orders put there (src/import/consumer.ts).
  // - events (step 15): threshold checks, fan-outs and webhook deliveries (src/events/consumer.ts).
  async queue(batch, env) {
    // One "queue.consume" span per batch (step 17), with the queue and the
    // message count; each consumer's database and queue spans nest inside it.
    const attributes = { "messaging.destination.name": batch.queue, "messaging.batch.message_count": batch.messages.length };
    const kind = queueKind(batch.queue);
    if (kind === "events") await withSpan("queue.consume", attributes, () => consumeEvents(batch.messages, env.AUTH_DB));
    else if (kind === "order-imports") await withSpan("queue.consume", attributes, () => consumeOrderImports(batch.messages, env.AUTH_DB));
    else {
      // A queue this code doesn't know: leave its messages for a person (they go to that queue's DLQ, if any).
      log.error("queue(): batch from an unknown queue", { queue: batch.queue, messages: batch.messages.length });
      batch.retryAll();
    }
  },

  // The daily clean-up (step 15, the cron in wrangler.jsonc): events older
  // than 30 days and lapsed subscriptions, company by company.
  async scheduled(_controller, env) {
    await pruneEvents(env.AUTH_DB);
  },
} satisfies ExportedHandler<Env>;
