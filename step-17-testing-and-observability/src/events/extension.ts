import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { userState } from "../state/user-state-stub";
import { getTenant, type TenantContext } from "../tenant/context";
import { EVENT_TYPES, EVENTS_EXTENSION, type EventArguments, EventName, LISTED_EVENT_TYPES } from "./catalog";
import { decodeCursor, encodeCursor, indexSubscription, latestSeq, readEvents, toOccurrence, unindexSubscriptions } from "./log";
import { callbackUrlProblem, parseSecret, verifyCallback } from "./webhook";
import { log } from "../observability/log";

// The MCP Events extension (io.modelcontextprotocol/events, Beta), the
// protocol side: events/list, events/poll, events/subscribe and
// events/unsubscribe, as custom methods on the same /mcp endpoint, behind the
// same sign-in. The SDK has no runtime for this extension, so, as with Tasks
// in step 14, the messages are defined here with Zod.
//
// Delivery modes:
//   poll     events/poll: the client asks with its cursor; nothing is kept
//            here between calls.
//   webhook  events/subscribe: the client registers an https URL and a secret;
//            the events queue POSTs signed events to it (src/events/consumer.ts).
//   push     events/stream is NOT offered. It needs one long request held open
//            per subscriber, and this server builds a fresh McpServer for every
//            request (createMcpHandler) and keeps no connections.
//
// Every method acts for the signed-in user in the company their token is for
// (getTenant). Nothing takes a company or user ID, so no argument can reach
// another company's events.

// The Events extension's own error codes.
const ResourceExhausted = -32025;
const Unsupported = -32026;
const CallbackEndpointError = -32027;

/** How often a polling client should ask, in ms. Events here are business news, not ticks. */
const NEXT_POLL_MS = 30_000;
/** Webhook subscriptions: 24 hours unless the client asks otherwise, at most 7 days, at least a minute. */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60_000;
/** At most this many webhook subscriptions per user and company. */
const MAX_SUBSCRIPTIONS = 20;

const Cursor = z.string().max(100).nullable().optional();

const PollParams = z.object({
  name: EventName,
  arguments: z.record(z.string(), z.unknown()).default({}),
  cursor: Cursor,
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).max(50).default(50),
});

const SubscribeParams = z.object({
  name: EventName,
  arguments: z.record(z.string(), z.unknown()).default({}),
  delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(2048), secret: z.string().max(200) }),
  cursor: Cursor,
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
});

const UnsubscribeParams = z.object({
  name: EventName,
  arguments: z.record(z.string(), z.unknown()).default({}),
  delivery: z.object({ url: z.string().max(2048) }),
});

/** The subscription's arguments, checked against the event's own schema; refused with the problem if they don't fit. */
function checkedArguments(name: EventName, args: Record<string, unknown>): EventArguments<EventName> {
  const parsed = EVENT_TYPES[name].arguments.safeParse(args);
  if (!parsed.success) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `These arguments don't fit ${name}: ${parsed.error.issues.map((i) => i.message).join("; ")}. events/list shows each event's inputSchema.`,
    );
  }
  return parsed.data as EventArguments<EventName>;
}

/** A cursor's position, or a clear error. null and absent mean "from now". */
function position(cursor: string | null | undefined): number | null {
  if (cursor === null || cursor === undefined) return null;
  const seq = decodeCursor(cursor);
  if (seq === null) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "cursor is not one this server gave out. Pass null to start from now.");
  return seq;
}

/** JSON with keys sorted, so the same arguments always give the same subscription ID. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * A webhook subscription's ID, as the spec defines it: derived from who
 * subscribed (company and user), where to, to what, with which arguments.
 * The client never chooses it, and it is no capability: knowing one lets you
 * do nothing.
 */
export async function subscriptionIdFor(tenant: TenantContext, url: string, name: EventName, args: unknown): Promise<string> {
  const key = new TextEncoder().encode(JSON.stringify([tenant.orgId, tenant.userId, url, name, canonical(args)]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  return `sub_${Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Turns a database failure into a protocol error the client can retry, with no internals in it. */
async function guarded<T>(method: string, tenant: TenantContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    log.error(`${method} failed`, { orgId: tenant.orgId, requestId: tenant.requestId, ...describeForLog(error) });
    throw new ProtocolError(ProtocolErrorCode.InternalError, `${method} failed for a moment. Try again shortly.`);
  }
}

// --- the methods -------------------------------------------------------------------

async function poll(params: z.infer<typeof PollParams>, ctx: ServerContext) {
  const tenant = getTenant(ctx);
  const args = checkedArguments(params.name, params.arguments);
  const after = position(params.cursor);
  return guarded("events/poll", tenant, () =>
    forTenant(tenant, "read", async (tx) => {
      if (after === null) {
        // Start from now: nothing yet, and a cursor at the newest event.
        return { events: [], cursor: encodeCursor(await latestSeq(tx)), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
      }
      const read = await readEvents(tx, {
        name: params.name,
        after,
        limit: params.maxEvents,
        minTotal: "minTotal" in args ? (args.minTotal as number | undefined) : undefined,
        maxAgeMs: params.maxAgeMs,
      });
      return {
        // Poll gives the cursor once for the whole response, not per event.
        events: read.events.map((event) => toOccurrence(event)),
        cursor: encodeCursor(read.next),
        truncated: read.truncated,
        hasMore: read.hasMore,
        nextPollMs: read.hasMore ? 0 : NEXT_POLL_MS,
      };
    }),
  );
}

async function subscribe(params: z.infer<typeof SubscribeParams>, ctx: ServerContext) {
  const tenant = getTenant(ctx);
  const args = checkedArguments(params.name, params.arguments);
  const { url, secret } = params.delivery;
  const urlProblem = callbackUrlProblem(url);
  if (urlProblem) throw new ProtocolError(ProtocolErrorCode.InvalidParams, urlProblem);
  if (!parseSecret(secret)) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
  }
  const from = position(params.cursor);
  const id = await subscriptionIdFor(tenant, url, params.name, args);
  const state = userState(tenant);

  // A new subscription: check the receiver owns the URL first (the spec's
  // challenge). A refresh of an existing one skips the check.
  const existing = await state.getSubscription(id);
  if (!existing) {
    if ((await state.listSubscriptions()).length >= MAX_SUBSCRIPTIONS) {
      throw new ProtocolError(ResourceExhausted, `At most ${MAX_SUBSCRIPTIONS} webhook subscriptions per user. Unsubscribe from one first.`);
    }
    const verified = await verifyCallback(url, secret, id);
    if (!verified.ok) {
      throw new ProtocolError(CallbackEndpointError, "The callback URL did not pass the verification challenge.", { reason: verified.reason });
    }
  }

  // The lapse time the server grants: the client's request, within limits. A
  // request for no expiry (null) gets the longest allowed instead; the client
  // sees the real time in refreshBefore and refreshes before it.
  const requested = params.ttlMs === undefined ? DEFAULT_TTL_MS : params.ttlMs === null ? MAX_TTL_MS : params.ttlMs;
  const ttl = Math.min(Math.max(requested, MIN_TTL_MS), MAX_TTL_MS);
  const refreshBefore = Date.now() + ttl;

  return guarded("events/subscribe", tenant, async () => {
    const latest = await forTenant(tenant, "read", latestSeq);
    await state.upsertSubscription({ id, name: params.name, arguments: args, url, secret, refreshBefore, cursor: encodeCursor(latest) });
    await forTenant(tenant, "write", (tx) =>
      indexSubscription(tx, { subscriptionId: id, userId: tenant.userId, name: params.name, arguments: args, expiresAt: refreshBefore }),
    );
    log.info("events: webhook subscription stored", {
      orgId: tenant.orgId,
      userId: tenant.userId,
      requestId: tenant.requestId,
      subscriptionId: id,
      name: params.name,
      refreshed: existing !== null,
    });
    return {
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      cursor: encodeCursor(latest),
      // Webhooks start from now: events after the client's old cursor aren't
      // replayed, and truncated says so. events/poll or list_recent_events can
      // fetch what was missed.
      truncated: from !== null && from < latest,
    };
  });
}

async function unsubscribe(params: z.infer<typeof UnsubscribeParams>, ctx: ServerContext) {
  const tenant = getTenant(ctx);
  const args = checkedArguments(params.name, params.arguments);
  const id = await subscriptionIdFor(tenant, params.delivery.url, params.name, args);
  return guarded("events/unsubscribe", tenant, async () => {
    // Idempotent: unsubscribing from something that isn't there succeeds too.
    await userState(tenant).removeSubscription(id);
    await forTenant(tenant, "write", (tx) => unindexSubscriptions(tx, tenant.userId, [id]));
    return {};
  });
}

/** The callback's host only, for logs: a path or query can carry the receiver's own tokens. */
function callbackHost(params: unknown): string | undefined {
  const url = (params as { delivery?: { url?: unknown } } | undefined)?.delivery?.url;
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).host;
  } catch {
    return "(not a URL)";
  }
}

/**
 * Wraps an Events method so every call leaves one log line: who called it
 * (company, user, request), which event, the callback's host for
 * subscriptions, and whether it was accepted or refused, with the refusal's
 * code and message. Never the URL's path, the secret or the arguments. This is
 * how you see in `wrangler tail` whether a client (ChatGPT) tried to subscribe
 * and why it was turned down.
 */
function logged<P, R>(method: string, run: (params: P, ctx: ServerContext) => Promise<R>) {
  return async (params: P, ctx: ServerContext): Promise<R> => {
    const tenant = getTenant(ctx);
    const base = {
      method,
      orgId: tenant.orgId,
      userId: tenant.userId,
      requestId: tenant.requestId,
      event: (params as { name?: unknown } | undefined)?.name,
      callbackHost: callbackHost(params),
    };
    try {
      const result = await run(params, ctx);
      log.info("events: call accepted", base);
      return result;
    } catch (error) {
      const refusal =
        error instanceof ProtocolError ? { code: error.code, message: error.message, data: error.data } : describeForLog(error);
      log.warn("events: call refused", { ...base, ...refusal });
      throw error;
    }
  };
}

/**
 * Advertises the extension and answers its methods. Must run before the
 * server connects, like every registration in createServer().
 */
export function registerEventsExtension(server: McpServer): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
  server.server.setRequestHandler(
    "events/list",
    { params: z.object({ cursor: z.string().optional() }) },
    logged("events/list", async () => ({ events: LISTED_EVENT_TYPES })),
  );
  server.server.setRequestHandler("events/poll", { params: PollParams }, logged("events/poll", poll));
  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, logged("events/subscribe", subscribe));
  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, logged("events/unsubscribe", unsubscribe));
  server.server.setRequestHandler(
    "events/stream",
    { params: z.looseObject({}) },
    logged("events/stream", async () => {
      throw new ProtocolError(Unsupported, "Push delivery (events/stream) is not offered by this server. Use events/poll or events/subscribe.", {
        feature: "push",
      });
    }),
  );
}
