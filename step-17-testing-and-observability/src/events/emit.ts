import { env } from "cloudflare:workers";
import { describeForLog } from "../log";
import { withSpan } from "../observability/spans";
import type { TenantContext } from "../tenant/context";
import { type TenantEnvelope, tenantEnvelope } from "../tenant/names";
import type { EventsMessage } from "./message";
import { log } from "../observability/log";

// Publishing to the events queue. A tool records its event in Neon inside its
// own transaction (src/events/log.ts, recordEvent), and only AFTER that commits
// does it put a small message on the queue and return. Everything slow (finding
// subscribers, calling their webhooks, waiting on a client that answers in ten
// seconds) happens later in the queue consumer, so no client can slow down or
// fail create_order.
//
// If sending to the queue fails, the tool still succeeds: the order and its
// event are saved, events/poll and list_recent_events show it, and only the
// webhook push is missed. That is logged, never reported as a failed order
// (a "failed" answer would invite the model to create the order again).

/** The calendar month (YYYY-MM, UTC) a date falls in. */
export function monthOf(date: string | Date): string {
  return (typeof date === "string" ? date : date.toISOString()).slice(0, 7);
}

/**
 * Only the current month (UTC) is checked against the target. A back-dated
 * order changes an old month's total, but telling managers now that last
 * March crossed a target set today would be noise, not news.
 */
export function isCurrentMonth(month: string, now = new Date()): boolean {
  return month === monthOf(now);
}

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

/** The messages to send once a new order (and its order.created event) is committed. */
export function afterOrderMessages(envelope: TenantEnvelope, eventId: string, orderDate: string): EventsMessage[] {
  const messages: EventsMessage[] = [{ v: 1, kind: "event.fanout", envelope, eventId }];
  const month = monthOf(orderDate);
  if (isCurrentMonth(month)) messages.push({ v: 1, kind: "threshold.check", envelope, month });
  return messages;
}

/** After create_order or submit_draft has committed: deliver order.created and check this month's target. */
export function publishAfterOrder(tenant: TenantContext, eventId: string, orderDate: string): Promise<boolean> {
  return publish(afterOrderMessages(tenantEnvelope(tenant), eventId, orderDate), tenant);
}
