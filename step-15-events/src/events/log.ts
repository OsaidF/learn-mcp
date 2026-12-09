import type { Row, Tx } from "../db/tenant";
import { EVENT_TYPES, type EventData, type EventName, type EventOccurrence, FOLLOW_UP_META_KEY, eventIdFor, eventIdKey, followUpFor } from "./catalog";

// The event log in Neon (migration 0014): reading and writing public.events
// and the event_subscriptions index. Every function runs inside a company's
// own transaction (forTenant), so row-level security applies, and every query
// still filters on org_id = $1 itself.

/** How long events are kept. Older ones are deleted by the daily clean-up, and a cursor from before then reports a gap (truncated). */
export const EVENT_RETENTION_DAYS = 30;

/** One stored event, as events/poll and list_recent_events return it. */
export type StoredEvent = {
  seq: number;
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
};

// --- cursors -------------------------------------------------------------------

/**
 * A cursor is a position in the company's own event counter (events.seq),
 * wrapped so clients treat it as opaque: base64url of "v1:<seq>". The version
 * lets the format change later without misreading an old cursor.
 */
export function encodeCursor(seq: number): string {
  return btoa(`v1:${seq}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The position in a cursor, or null if it isn't one this server made. */
export function decodeCursor(cursor: string): number | null {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(cursor)) return null;
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const match = /^v1:(\d{1,15})$/.exec(text);
  return match ? Number(match[1]) : null;
}

// --- writing ---------------------------------------------------------------------

/**
 * The company's event lock. It is the same advisory lock create_order takes
 * for order numbers (src/db/create-order.ts): an order and its event are
 * numbered under one lock, and a threshold event written by the queue waits
 * for it too. Transaction-level, so it is released at COMMIT or ROLLBACK, and
 * taking it again in the same transaction is allowed.
 */
async function lockCompanyEvents(tx: Tx): Promise<void> {
  await tx.queryForCompany("select pg_advisory_xact_lock(hashtext('stockroom:order-number:' || $1))");
}

/**
 * Records one event in the company's log, inside the caller's transaction.
 * The data is checked by the event's own schema first, so nothing malformed
 * or oversized is ever stored or sent.
 *
 * Returns the event's ID and whether this call wrote it. The ID is derived
 * from what happened (eventIdFor), so recording the same happening twice
 * (a retried check, two checks at once) writes one row: the second finds
 * the unique (org_id, event_id) taken and writes nothing.
 */
export async function recordEvent<N extends EventName>(
  tx: Tx,
  orgId: string,
  name: N,
  data: EventData<N>,
): Promise<{ eventId: string; created: boolean }> {
  const checked = EVENT_TYPES[name].data.parse(data) as EventData<N>;
  const eventId = await eventIdFor(orgId, name, ...eventIdKey(name, checked));
  await lockCompanyEvents(tx);
  // max + 1 under the lock: numbers commit in order (see migration 0014).
  const rows = await tx.queryForCompany(
    `insert into events (org_id, seq, event_id, name, data)
     select $1, coalesce(max(seq), 0) + 1, $2, $3, $4::jsonb from events where org_id = $1
     on conflict (org_id, event_id) do nothing
     returning seq`,
    [eventId, name, JSON.stringify(checked)],
  );
  return { eventId, created: rows.length > 0 };
}

// --- reading ---------------------------------------------------------------------

/**
 * A stored event as the spec delivers it, with its suggested follow-up in
 * _meta. Poll leaves the cursor out (it gives one per response); a webhook
 * delivery includes it.
 */
export function toOccurrence(event: StoredEvent, cursor?: string): EventOccurrence {
  return {
    eventId: event.eventId,
    name: event.name,
    timestamp: event.timestamp,
    data: event.data,
    ...(cursor === undefined ? {} : { cursor }),
    _meta: { [FOLLOW_UP_META_KEY]: followUpFor(event.name, event.data) },
  };
}

function toStoredEvent(row: Row): StoredEvent {
  return {
    seq: Number(row.seq),
    eventId: String(row.event_id),
    name: row.name as EventName,
    timestamp: String(row.occurred_at),
    data: row.data as Record<string, unknown>,
  };
}

const EVENT_COLUMNS = `seq::text as seq, event_id, name, data,
  to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as occurred_at`;

/** One event by its ID, or null if this company has none with that ID. */
export async function readEvent(tx: Tx, eventId: string): Promise<StoredEvent | null> {
  const [row] = await tx.queryForCompany(`select ${EVENT_COLUMNS} from events where org_id = $1 and event_id = $2`, [eventId]);
  return row ? toStoredEvent(row) : null;
}

/** The company's newest position: where "start from now" begins. 0 when it has no events yet. */
export async function latestSeq(tx: Tx): Promise<number> {
  const [row] = await tx.queryForCompany("select coalesce(max(seq), 0)::text as seq from events where org_id = $1");
  return Number(row!.seq);
}

export type ReadOptions = {
  /** Only this event; undefined for every event. */
  name?: EventName;
  /** Only events after this position (from a cursor). */
  after: number;
  /** At most this many events. */
  limit: number;
  /** order.created only: orders at or above this total (a subscription argument). */
  minTotal?: number;
  /** Skip events older than this many milliseconds (the spec's maxAgeMs). */
  maxAgeMs?: number;
};

export type ReadResult = {
  events: StoredEvent[];
  /** Where to continue from next time. */
  next: number;
  /** More events are waiting after `next`. */
  hasMore: boolean;
  /** Some events after the given position are gone: deleted after 30 days, or skipped by maxAgeMs. */
  truncated: boolean;
};

/**
 * The company's events after a position, oldest first: the one query behind
 * events/poll and list_recent_events, so the two always agree.
 */
export async function readEvents(tx: Tx, options: ReadOptions): Promise<ReadResult> {
  const floor = options.maxAgeMs === undefined ? null : new Date(Date.now() - options.maxAgeMs).toISOString();
  const rows = await tx.queryForCompany(
    `select ${EVENT_COLUMNS}
       from events
      where org_id = $1 and seq > $2::bigint
        and ($3::text is null or name = $3)
        and ($4::numeric is null or (name = 'order.created' and (data->>'total')::numeric >= $4))
        and ($5::timestamptz is null or occurred_at >= $5)
      order by seq
      limit $6`,
    [options.after, options.name ?? null, options.minTotal ?? null, floor, options.limit + 1],
  );
  const hasMore = rows.length > options.limit;
  const events = rows.slice(0, options.limit).map(toStoredEvent);

  // A gap: the oldest kept event comes after the next one we expected (the
  // rest were deleted), or maxAgeMs skipped some.
  const [gap] = await tx.queryForCompany(
    `select coalesce((select min(seq) from events where org_id = $1), 1) > $2::bigint + 1 as pruned,
            ($3::timestamptz is not null and exists (
               select 1 from events where org_id = $1 and seq > $2::bigint and occurred_at < $3)) as skipped`,
    [options.after, floor],
  );
  const truncated = options.after > 0 && Boolean(gap!.pruned || gap!.skipped);

  // Where to continue: after the last event returned, or, when nothing else is
  // waiting, after the company's newest event of any kind, so a quiet
  // subscription's cursor still moves forward (the spec asks for this). Safe
  // because numbers commit in order: anything later gets a bigger number.
  const next = hasMore ? events.at(-1)!.seq : Math.max(options.after, events.at(-1)?.seq ?? 0, await latestSeq(tx));
  return { events, next, hasMore, truncated };
}

/**
 * The company's newest events, returned oldest first, and the newest position
 * as where to continue. For list_recent_events with no cursor: "what happened
 * lately" rather than "everything since the beginning".
 */
export async function readRecent(
  tx: Tx,
  options: { name?: EventName; limit: number; minTotal?: number; maxAgeMs: number },
): Promise<{ events: StoredEvent[]; next: number }> {
  const floor = new Date(Date.now() - options.maxAgeMs).toISOString();
  const rows = await tx.queryForCompany(
    `select ${EVENT_COLUMNS}
       from events
      where org_id = $1
        and ($2::text is null or name = $2)
        and ($3::numeric is null or (name = 'order.created' and (data->>'total')::numeric >= $3))
        and occurred_at >= $4::timestamptz
      order by seq desc
      limit $5`,
    [options.name ?? null, options.minTotal ?? null, floor, options.limit],
  );
  return { events: rows.map(toStoredEvent).reverse(), next: await latestSeq(tx) };
}

// --- the monthly total ---------------------------------------------------------

/**
 * A calendar month's sales so far (YYYY-MM), counted the way the reports
 * count them (src/db/questions.ts): what was paid, quantity times the price on
 * the order line.
 */
export async function monthTotal(tx: Tx, month: string): Promise<{ total: number; orderCount: number }> {
  const [row] = await tx.queryForCompany(
    `select coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 as total,
            count(distinct o.order_id)::int as order_count
       from orders o
       join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1 and o.order_date >= ($2 || '-01')::date and o.order_date < ($2 || '-01')::date + interval '1 month'`,
    [month],
  );
  return { total: Number(row!.total), orderCount: Number(row!.order_count) };
}

// --- the subscription index ----------------------------------------------------

/** One row of the index: who in the company subscribed to what, without the callback URL or secret. */
export type IndexedSubscription = { subscriptionId: string; userId: string; arguments: Record<string, unknown> };

/** Adds or refreshes a user's subscription in the company's index. */
export async function indexSubscription(
  tx: Tx,
  sub: { subscriptionId: string; userId: string; name: EventName; arguments: Record<string, unknown>; expiresAt: number },
): Promise<void> {
  await tx.queryForCompany(
    `insert into event_subscriptions (org_id, subscription_id, user_id, name, arguments, expires_at)
     values ($1, $2, $3, $4, $5::jsonb, to_timestamp($6::float8 / 1000))
     on conflict (org_id, subscription_id) do update set expires_at = excluded.expires_at`,
    [sub.subscriptionId, sub.userId, sub.name, JSON.stringify(sub.arguments), sub.expiresAt],
  );
}

/** Removes subscriptions from the index: the given ones, or every one of the user's when ids is undefined. */
export async function unindexSubscriptions(tx: Tx, userId: string, ids?: string[]): Promise<void> {
  await tx.queryForCompany(
    "delete from event_subscriptions where org_id = $1 and user_id = $2 and ($3::text[] is null or subscription_id = any($3::text[]))",
    [userId, ids ?? null],
  );
}

/** The company's live subscriptions to one event. Only this company's: the query and row-level security both say so. */
export async function subscribersOf(tx: Tx, name: EventName): Promise<IndexedSubscription[]> {
  const rows = await tx.queryForCompany(
    `select subscription_id, user_id, arguments from event_subscriptions
      where org_id = $1 and name = $2 and expires_at > now()
      order by subscription_id`,
    [name],
  );
  return rows.map((r) => ({
    subscriptionId: String(r.subscription_id),
    userId: String(r.user_id),
    arguments: r.arguments as Record<string, unknown>,
  }));
}

/** The daily clean-up for one company: events past retention and lapsed subscriptions. */
export async function pruneCompany(tx: Tx): Promise<{ events: number; subscriptions: number }> {
  // The newest event is always kept, even when it is old: numbering continues
  // from it, so a new event never reuses a number a client's cursor has passed.
  const events = await tx.queryForCompany(
    `delete from events
      where org_id = $1 and occurred_at < now() - make_interval(days => $2)
        and seq < (select max(seq) from events where org_id = $1)
      returning 1`,
    [EVENT_RETENTION_DAYS],
  );
  const subscriptions = await tx.queryForCompany("delete from event_subscriptions where org_id = $1 and expires_at <= now() returning 1");
  return { events: events.length, subscriptions: subscriptions.length };
}
