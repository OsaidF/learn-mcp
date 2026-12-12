import { env } from "cloudflare:workers";
import { describeForLog } from "../log";
import { withSpan } from "../observability/spans";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/names";
import type { EventsMessage } from "./message";
import { log } from "../observability/log";

// Publishing to the events queue. A tool records its event in Neon inside its
// own transaction (src/events/log.ts, recordEvent), and only AFTER that commits
// does it put a small message on the queue and return. Everything slow (finding
// subscribers, calling their webhooks, waiting on a client that answers in ten
// seconds) happens later in the queue consumer, so no client can slow down or
// fail the tool.
//
// If sending to the queue fails, the tool still succeeds: the change and its
// event are saved, events/poll and list_recent_events show it, and only the
// webhook push is missed. That is logged, never reported as a failed change
// (a "failed" answer would invite the model to make the change again).

/** Sends messages to the events queue. Never throws: a failure is logged and the caller carries on. */
export async function publish(messages: EventsMessage[], context: { requestId: string; orgId: string }): Promise<boolean> {
  if (messages.length === 0) return true;
  try {
    // sendBatch takes at most 100 messages; callers here send one or two, and
    // the fan-out chunks its own.
    await withSpan(
      "queue.send",
      { "messaging.destination.name": "events", "messaging.batch.message_count": messages.length, "stockroom.org_id": context.orgId, "stockroom.request_id": context.requestId },
      () => env.EVENTS.sendBatch(messages.map((body) => ({ body, contentType: "json" as const }))),
    );
    return true;
  } catch (error) {
    log.error("events: could not publish to the queue", {
      orgId: context.orgId,
      requestId: context.requestId,
      kinds: messages.map((m) => m.kind),
      ...describeForLog(error),
    });
    return false;
  }
}

/** After a tool's transaction (with its recorded event) has committed: fan the event out to subscribers. */
export function publishEvent(tenant: TenantContext, eventId: string): Promise<boolean> {
  return publish([{ v: 1, kind: "event.fanout", envelope: tenantEnvelope(tenant), eventId }], tenant);
}
