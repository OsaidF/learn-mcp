import { forTenant } from "../db/tenant";
import { type QueueMessage, retryDelaySeconds } from "../queues";
import { describeForLog } from "../log";
import { resolveTenant, type TenantContext } from "../tenant/context";
import { serviceIdentity } from "../tenant/service";
import { userState } from "../state/user-state-stub";
import { EVENT_TYPES, type EventArguments, type EventData, type EventName, matchesArguments } from "./catalog";
import { publish } from "./emit";
import { encodeCursor, readEvent, subscribersOf, toOccurrence, unindexSubscriptions } from "./log";
import { type EventDeliver, type EventFanout, EventsMessage } from "./message";
import { post } from "./webhook";
import { log } from "../observability/log";

// The CONSUMER of the events queue (learn-mcp-step-21-events). Two kinds of
// message, each a short step that can be retried on its own:
//
//   event.fanout     Find the company's live subscribers to one event and
//                    queue one event.deliver per subscriber.
//   event.deliver    Send one event to one subscriber's webhook, signed.
//
// TENANT ISOLATION. Every message carries the step 7 tenant envelope. The
// event and the subscriber list are read inside the envelope's company only
// (forTenant: org_id filters and row-level security), so a fan-out can only
// ever reach that company's subscribers. Each delivery then re-checks, in D1,
// that the SUBSCRIBER is still a member of that company before anything is
// sent: removing someone from the company stops their events on the next
// delivery, and ends their subscriptions.
//
// AT LEAST ONCE. A message can arrive twice. Recording an event is keyed by its
// stable eventId (a second insert writes nothing); a fan-out run twice queues
// the same deliveries twice; and the subscriber's UserState remembers what it
// was sent, so the second copy of a delivery sends nothing.
//
// Work with no person behind it (the fan-out) runs as the
// events service's own least-role identity (src/tenant/service.ts), and its
// logs say actor "service:events".

/** Must match max_retries for the events queue in wrangler.jsonc. */
export const EVENTS_MAX_RETRIES = 5;

/** sendBatch takes at most 100 messages. */
const BATCH = 100;

/** Handles every message of one batch, one at a time. Never throws: each message is acked or retried on its own. */
export async function consumeEvents(messages: readonly QueueMessage[], authDb: D1Database): Promise<void> {
  for (const message of messages) {
    const parsed = EventsMessage.safeParse(message.body);
    if (!parsed.success) {
      // Not a message this code can read: retrying won't change that.
      log.error("events: unreadable message dropped", { messageId: message.id, issues: parsed.error.issues.length });
      message.ack();
      continue;
    }
    try {
      const outcome = await handle(parsed.data, authDb);
      if (outcome === "retry") message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      else message.ack();
    } catch (error) {
      log.error("events: a message failed", {
        messageId: message.id,
        kind: parsed.data.kind,
        attempts: message.attempts,
        lastTry: message.attempts > EVENTS_MAX_RETRIES,
        requestId: parsed.data.envelope.requestId,
        ...describeForLog(error),
      });
      // After the last try, Cloudflare moves it to the events DLQ for a person to look at.
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

type Outcome = "done" | "retry";

function handle(message: EventsMessage, authDb: D1Database): Promise<Outcome> {
  switch (message.kind) {
    case "event.fanout":
      return fanOut(message, authDb);
    case "event.deliver":
      return deliver(message, authDb);
  }
}

// --- event.fanout ---------------------------------------------------------------------

async function fanOut(message: EventFanout, authDb: D1Database): Promise<Outcome> {
  const service = await serviceIdentity(authDb, message.envelope);
  if (!service) return "done";
  // The event and its subscribers, both read inside the envelope's company only.
  const found = await forTenant(service, "read", async (tx) => {
    const event = await readEvent(tx, message.eventId);
    if (!event) return null;
    return { event, subscribers: await subscribersOf(tx, event.name) };
  });
  if (!found) {
    // No such event in this company (deleted after 30 days, or an ID from somewhere else): nothing to send.
    log.warn("events: fan-out for an unknown event", { orgId: service.orgId, requestId: service.requestId, eventId: message.eventId });
    return "done";
  }
  const { event, subscribers } = found;
  const data = event.data as EventData<typeof event.name>;
  const deliveries: EventsMessage[] = subscribers
    .filter((sub) => {
      const args = EVENT_TYPES[event.name].arguments.safeParse(sub.arguments);
      return args.success && matchesArguments(event.name, args.data as EventArguments<EventName>, data);
    })
    .map((sub) => ({
      v: 1,
      kind: "event.deliver",
      // The subscriber's envelope: same company, the subscriber's own user ID.
      envelope: { orgId: service.orgId, userId: sub.userId, requestId: message.envelope.requestId },
      subscriptionId: sub.subscriptionId,
      eventId: event.eventId,
      name: event.name,
    }));
  for (let i = 0; i < deliveries.length; i += BATCH) {
    // Retrying the whole fan-out after a partial send is safe: deliveries
    // already made are recognised as duplicates by each subscriber's UserState.
    if (!(await publish(deliveries.slice(i, i + BATCH), service))) return "retry";
  }
  return "done";
}

// --- event.deliver --------------------------------------------------------------------

async function deliver(message: EventDeliver, authDb: D1Database): Promise<Outcome> {
  // Authority at delivery time: is the subscriber STILL a member of this
  // company? The envelope says who subscribed; it never proves they still may.
  const resolved = await resolveTenant(authDb, message.envelope);
  if (!resolved.ok) {
    await terminate(message, authDb, resolved.refusal);
    return "done";
  }
  const subscriber: TenantContext = { ...resolved.tenant, requestId: message.envelope.requestId };

  const event = await forTenant(subscriber, "read", (tx) => readEvent(tx, message.eventId));
  if (!event || event.name !== message.name) return "done"; // not this company's event (or long gone)

  // Every inventory event is deduplicated by its own ID; none is "once per month".
  const month = null;
  const cursor = encodeCursor(event.seq);
  // The occurrence, with its suggested follow-up in _meta (src/events/catalog.ts).
  const body = JSON.stringify(toOccurrence(event, cursor));
  const state = userState(subscriber);
  const now = Date.now();
  const plan = await state.prepareDelivery(message.subscriptionId, { eventId: event.eventId, name: event.name, month, body }, now);
  if (plan.status === "duplicate" || plan.status === "gone") return "done";
  if (plan.status === "busy") return "retry";

  const outcome = await post(plan.url, plan.headers, body);
  const fields = { orgId: subscriber.orgId, onBehalfOf: subscriber.userId, requestId: subscriber.requestId, subscriptionId: message.subscriptionId, eventId: event.eventId };
  switch (outcome.kind) {
    case "delivered":
      await state.finishDelivery(message.subscriptionId, { eventId: event.eventId, month, cursor }, true, Date.now());
      log.info("events: delivered", fields);
      return "done";
    case "gone":
      // 410: the receiver ended the subscription. Delete it here and in the index.
      await state.removeSubscription(message.subscriptionId);
      await forTenant(subscriber, "write", (tx) => unindexSubscriptions(tx, subscriber.userId, [message.subscriptionId]));
      log.info("events: the receiver ended a subscription (410)", fields);
      return "done";
    case "rejected":
      // 413: never retried, as the spec says. The subscription stays.
      await state.finishDelivery(message.subscriptionId, { eventId: event.eventId, month, cursor }, false, Date.now());
      log.warn("events: the receiver refused an event", { ...fields, status: outcome.status });
      return "done";
    case "retry":
      await state.finishDelivery(message.subscriptionId, { eventId: event.eventId, month, cursor }, false, Date.now());
      log.warn("events: delivery failed, will retry", { ...fields, reason: outcome.reason });
      return "retry";
  }
}

/**
 * The subscriber has lost access (removed from the company, or the company is
 * gone): end ALL their subscriptions in this company, tell each callback once
 * with a signed "terminated" notice, and drop them from the index. Runs as the
 * events service, and the log says so.
 */
async function terminate(message: EventDeliver, authDb: D1Database, reason: string): Promise<void> {
  log.warn("events: subscriber no longer has access; ending their subscriptions", {
    actor: "service:events",
    onBehalfOf: message.envelope.userId,
    orgId: message.envelope.orgId,
    requestId: message.envelope.requestId,
    reason,
  });
  const service = await serviceIdentity(authDb, message.envelope);
  if (!service) return;
  // The object is named from the envelope's company and user, which came from
  // this company's own index row (read under row-level security in the fan-out).
  const notices = await userState(service).terminateSubscriptions("all", {
    code: -32024, // Forbidden, in the Events extension's error codes
    message: "Access to this company's events was revoked.",
  });
  await forTenant(service, "write", (tx) => unindexSubscriptions(tx, service.userId));
  // Best effort, once: the subscription is already gone whatever the receiver answers.
  await Promise.all(notices.map((n) => post(n.url, n.headers, n.body, 5_000).catch(() => undefined)));
}
