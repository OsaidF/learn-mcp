import { DurableObject } from "cloudflare:workers";
import type { EventName } from "../events/catalog";
import { signedHeaders } from "../events/webhook";

/**
 * UserState: one Durable Object per signed-in user, per company.
 *
 * It holds the small pieces of state that must survive between tool calls and
 * stay exactly right under concurrent calls: the user's rate-limit counters
 * and the confirmations they have used (step 16). It also holds the user's webhook
 * subscriptions to events (the callback URL and secret, which never leave
 * this object) and which events each one has already been sent, so a queue
 * message delivered twice sends nothing twice. Business records never live
 * here: Neon stays the source of truth (a purchase-order draft is a Neon row).
 *
 * Why a Durable Object, not module memory, KV or Neon:
 * - The /mcp handler is stateless (createMcpHandler builds a fresh McpServer per
 *   request), and any isolate anywhere may serve the next call, so memory
 *   can't hold anything between calls (book lesson 17.4).
 * - KV can be up to a minute stale in other locations: two quick calls could
 *   both read an old counter.
 * - Each object runs one request at a time over its own SQLite storage, so a
 *   read-check-write on that storage can't race.
 *
 * Who it belongs to is decided by its NAME, never by anything inside it. The
 * only way to reach one is userState(tenant) in ./user-state-stub.ts, which
 * names it org:<orgId>:user:<userId> from the verified tenant context. So no
 * method here takes a company or user ID: whoever reaches this object is
 * already its owner.
 *
 * Storage is the object's own SQLite database (ctx.storage.sql), declared as
 * "storage": "sqlite" under "exports" in wrangler.jsonc. Memory (fields on
 * this class) is only a cache: an idle object is evicted after a few seconds
 * and its fields are lost, while its storage stays. So this class keeps no
 * fields at all, and every method reads what it needs from storage.
 *
 * Every method is synchronous SQL inside transactionSync: no await between a
 * read and the write that depends on it, so nothing can slip in between, and
 * a throw rolls the whole change back.
 */

// The write rate limit: at most WRITE_LIMIT write-tool calls per user (per
// company) in any WRITE_WINDOW_MS. A sliding window: each call is stamped, and
// only the stamps from the last minute count, so there is no moment at the
// turn of a minute when 40 calls could get through.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

// Step 16: the other per-user limits, counted the same sliding-window way in
// their own buckets, so reads never use up the write allowance:
//   request  every /mcp request (tools, resources, skills, tasks, events/poll): a backstop
//   read     read-only tool calls
//   search   the tools that embed text with Workers AI on every call (a cost per call)
export const CALL_LIMITS = {
  request: { limit: 300, windowMs: 60_000 },
  read: { limit: 120, windowMs: 60_000 },
  search: { limit: 30, windowMs: 60_000 },
} as const;
export type CallBucket = keyof typeof CALL_LIMITS;
/** The longest window of any bucket: stamps older than this are never needed again. */
const LONGEST_WINDOW_MS = Math.max(...Object.values(CALL_LIMITS).map((b) => b.windowMs));

// Events (step 15). How long one delivery may hold its "sending" mark before
// another copy of the same queue message may try again (so a crashed consumer
// frees it). Longer than the 10-second webhook timeout.
const DELIVERY_LEASE_MS = 60_000;
// How long a sent event is remembered, to recognise a late duplicate. Queue
// retries end within an hour; a week is generous.
export const DELIVERY_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

export type WriteLimitCheck =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number };

/** Subscription arguments: flat JSON values, so they cross Durable Object RPC as they are. */
export type SubscriptionArguments = Record<string, string | number | boolean | null>;

/** A webhook subscription as the rest of the server sees it: no secret. */
export type SubscriptionInfo = {
  id: string;
  name: EventName;
  arguments: SubscriptionArguments;
  url: string;
  /** When it lapses unless refreshed (ms since the epoch). */
  refreshBefore: number;
  /** The newest position delivered to it (an opaque cursor), or null. */
  cursor: string | null;
};

/** A new or refreshed subscription, as events/subscribe stores it. */
export type SubscriptionWrite = SubscriptionInfo & { secret: string };

/** What to do with one event for one subscription. */
export type DeliveryPlan =
  /** Send it: POST these headers and the body to url. */
  | { status: "send"; url: string; headers: Record<string, string> }
  /** Already sent (or, for a monthly event, this month already was): do nothing. */
  | { status: "duplicate" }
  /** Another copy of this message is sending it right now: try again later. */
  | { status: "busy" }
  /** The subscription no longer exists or has lapsed: do nothing. */
  | { status: "gone" };

/** A signed termination notice, to POST once to a subscription that has just been removed. */
export type TerminationNotice = { id: string; url: string; headers: Record<string, string>; body: string };

type SubscriptionRow = {
  id: string;
  name: string;
  arguments: string;
  url: string;
  secret: string;
  refresh_before: number;
  cursor: string | null;
  last_threshold_month: string | null;
};

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The object's own tables, created on first use. Runs on every start (after
    // each eviction too), so every statement must be safe to repeat.
    // - write_call: when each recent write-tool call was let through (ms), for
    //               the rate limit. Never more than WRITE_LIMIT rows.
    // - event_subscription: the user's webhook subscriptions (step 15). The
    //               secret signs deliveries and never leaves this object.
    //               last_threshold_month: for a once-a-month event, the newest
    //               month it was sent (no inventory event uses it today).
    // - event_delivery: which events each subscription has been sent
    //               ('delivered') or is being sent ('sending', until a lease
    //               runs out). The duplicate check for queue redeliveries.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS write_call (
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_subscription (
        id                   TEXT PRIMARY KEY,
        name                 TEXT NOT NULL,
        arguments            TEXT NOT NULL,
        url                  TEXT NOT NULL,
        secret               TEXT NOT NULL,
        refresh_before       INTEGER NOT NULL,
        cursor               TEXT,
        last_threshold_month TEXT
      );
      CREATE TABLE IF NOT EXISTS event_delivery (
        subscription_id TEXT NOT NULL,
        event_id        TEXT NOT NULL,
        state           TEXT NOT NULL CHECK (state IN ('sending', 'delivered')),
        at              INTEGER NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS used_confirmation (
        nonce      TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      -- Step 16: one row per counted call, per bucket (CALL_LIMITS).
      CREATE TABLE IF NOT EXISTS call_stamp (
        bucket TEXT NOT NULL,
        at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS call_stamp_by_bucket ON call_stamp (bucket, at);
    `);
  }

  // --- Confirmations (step 16) ------------------------------------------------

  /**
   * Uses up one confirmation of a destructive tool (src/confirm/confirmation.ts):
   * true the first time a nonce is seen, false ever after. The seal already
   * stops a confirmation being changed, moved to another user or used late;
   * this stops the same user replaying it within its few minutes, which would
   * otherwise import the same orders twice.
   *
   * One synchronous transaction, like the rate limit: two retries arriving at
   * once are answered one after the other, and only one gets true. Rows are
   * kept only until the confirmation would have expired anyway.
   */
  useConfirmation(nonce: string, expiresAt: number, now: number): boolean {
    return this.ctx.storage.transactionSync((): boolean => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM used_confirmation WHERE expires_at <= ?", now);
      const seen = sql.exec<{ n: number }>("SELECT count(*) AS n FROM used_confirmation WHERE nonce = ?", nonce).one();
      if (seen.n > 0) return false;
      sql.exec("INSERT INTO used_confirmation (nonce, expires_at) VALUES (?, ?)", nonce, expiresAt);
      return true;
    });
  }

  // --- The write rate limit ---------------------------------------------------

  /**
   * Counts one write-tool call, if the user has room for it: at most
   * WRITE_LIMIT in the last WRITE_WINDOW_MS. A refused call isn't counted, so
   * waiting is always enough to get through again.
   *
   * Read, check and write happen in one synchronous transaction, with no await
   * in between. The object runs one call at a time, so 25 calls arriving at
   * once from different isolates are counted one after another, and exactly
   * 20 get through. A counter in KV could let more through, because two calls
   * could both read the same stale count.
   */
  checkWriteLimit(now: number): WriteLimitCheck {
    return this.ctx.storage.transactionSync((): WriteLimitCheck => {
      const sql = this.ctx.storage.sql;
      // Forget calls that have left the window, so the table stays tiny.
      sql.exec("DELETE FROM write_call WHERE at <= ?", now - WRITE_WINDOW_MS);
      const recent = sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM write_call").one();
      if (recent.n >= WRITE_LIMIT) {
        // The oldest counted call leaves the window at oldest + WRITE_WINDOW_MS,
        // freeing one slot. Round up, so "try again in N seconds" is never early.
        const freesAt = (recent.oldest ?? now) + WRITE_WINDOW_MS;
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)) };
      }
      sql.exec("INSERT INTO write_call (at) VALUES (?)", now);
      return { allowed: true, remaining: WRITE_LIMIT - recent.n - 1 };
    });
  }

  /**
   * The same sliding window as checkWriteLimit, for one of the CALL_LIMITS
   * buckets (step 16). A refused call isn't counted.
   */
  checkCallLimit(bucket: CallBucket, now: number): WriteLimitCheck {
    const { limit, windowMs } = CALL_LIMITS[bucket];
    return this.ctx.storage.transactionSync((): WriteLimitCheck => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM call_stamp WHERE bucket = ? AND at <= ?", bucket, now - windowMs);
      const recent = sql
        .exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM call_stamp WHERE bucket = ?", bucket)
        .one();
      if (recent.n >= limit) {
        const freesAt = (recent.oldest ?? now) + windowMs;
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)) };
      }
      sql.exec("INSERT INTO call_stamp (bucket, at) VALUES (?, ?)", bucket, now);
      return { allowed: true, remaining: limit - recent.n - 1 };
    });
  }

  // --- Clean-up alarm ----------------------------------------------------------

  /**
   * Runs when the object's alarm goes off, even if the object has
   * been asleep (evicted) since: the runtime starts it again, runs the
   * constructor (which only creates tables if missing), then this method.
   *
   * Alarms are delivered at least once, and a failed run is retried, so this
   * must be safe to run any number of times. It decides everything from
   * storage, never from the fact that it fired. It forgets rate-limit stamps
   * that have left the window, lapsed subscriptions and old delivery records.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM write_call WHERE at <= ?", now - WRITE_WINDOW_MS);
      sql.exec("DELETE FROM call_stamp WHERE at <= ?", now - LONGEST_WINDOW_MS);
      // Step 15: subscriptions the client stopped refreshing, and the memory of
      // events sent long enough ago that no duplicate can still arrive.
      const lapsed = sql.exec<{ id: string }>("SELECT id FROM event_subscription WHERE refresh_before <= ?", now).toArray();
      for (const { id } of lapsed) this.deleteSubscription(id);
      sql.exec("DELETE FROM event_delivery WHERE at <= ?", now - DELIVERY_MEMORY_MS);
    });
    // Alarms don't repeat by themselves: set the next one only if something remains.
    await this.scheduleAlarm();
  }

  /**
   * Sets the object's one alarm to its earliest deadline, or cancels it when
   * there is none: the first subscription to lapse, and the oldest sent event
   * to forget.
   */
  private async scheduleAlarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { lapse } = sql.exec<{ lapse: number | null }>("SELECT min(refresh_before) AS lapse FROM event_subscription").one();
    const { oldest } = sql.exec<{ oldest: number | null }>("SELECT min(at) AS oldest FROM event_delivery").one();
    const deadlines = [lapse, oldest === null ? null : oldest + DELIVERY_MEMORY_MS].filter(
      (deadline): deadline is number => deadline !== null,
    );
    if (deadlines.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  // --- Event subscriptions (step 15) -------------------------------------------
  //
  // The user's webhook subscriptions live here, not in Neon: the secret is the
  // key that proves a delivery came from this server, so it stays in one place
  // that only this user's own requests and deliveries can reach. Neon keeps a
  // secret-free index (event_subscriptions) so the queue can find a company's
  // subscribers without opening every user's object.

  /** Adds a subscription, or refreshes one (a new lapse time, and the secret the client sent). */
  async upsertSubscription(sub: SubscriptionWrite): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO event_subscription (id, name, arguments, url, secret, refresh_before, cursor)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET secret = excluded.secret, refresh_before = excluded.refresh_before`,
      sub.id,
      sub.name,
      JSON.stringify(sub.arguments),
      sub.url,
      sub.secret,
      sub.refreshBefore,
      sub.cursor,
    );
    await this.scheduleAlarm();
  }

  /** One subscription, without its secret, or null if this user has none with that ID. */
  getSubscription(id: string): SubscriptionInfo | null {
    const row = this.ctx.storage.sql.exec<SubscriptionRow>("SELECT * FROM event_subscription WHERE id = ?", id).toArray()[0];
    return row ? toInfo(row) : null;
  }

  /** Every subscription of this user's, without secrets. */
  listSubscriptions(): SubscriptionInfo[] {
    return this.ctx.storage.sql.exec<SubscriptionRow>("SELECT * FROM event_subscription ORDER BY id").toArray().map(toInfo);
  }

  /** Removes one subscription. True if it existed. Safe to repeat (events/unsubscribe is idempotent). */
  async removeSubscription(id: string): Promise<boolean> {
    const removed = this.ctx.storage.transactionSync(() => this.deleteSubscription(id));
    if (removed) await this.scheduleAlarm();
    return removed;
  }

  /**
   * Removes subscriptions (the given IDs, or all of them) and returns a signed
   * "terminated" notice for each, which the caller POSTs once. Used when the
   * user has lost access: the spec says to end the subscription and tell the
   * client, rather than go quiet.
   */
  async terminateSubscriptions(ids: string[] | "all", error: { code: number; message: string }): Promise<TerminationNotice[]> {
    const rows = this.ctx.storage.transactionSync(() => {
      const all = this.ctx.storage.sql.exec<SubscriptionRow>("SELECT * FROM event_subscription").toArray();
      const chosen = ids === "all" ? all : all.filter((row) => ids.includes(row.id));
      for (const row of chosen) this.deleteSubscription(row.id);
      return chosen;
    });
    if (rows.length > 0) await this.scheduleAlarm();
    const body = JSON.stringify({ type: "terminated", error });
    return Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        url: row.url,
        body,
        headers: await signedHeaders(row.secret, `msg_${crypto.randomUUID()}`, row.id, body),
      })),
    );
  }

  /**
   * Step one of sending an event: decides whether this subscription should get
   * it, and if so marks it "sending" and returns the signed request.
   *
   * This is the duplicate check. Queues deliver at least once and a fan-out can
   * run twice, so the same (subscription, event) can arrive here more than
   * once. Checked and marked in one synchronous transaction, so two copies
   * running at once can't both get "send":
   *   - already delivered                   -> duplicate
   *   - another copy is sending it now      -> busy (try again later)
   *   - a monthly event for a month this subscription already got -> duplicate
   */
  async prepareDelivery(
    subscriptionId: string,
    event: { eventId: string; name: EventName; month: string | null; body: string },
    now: number,
  ): Promise<DeliveryPlan> {
    type Decision = { status: "send"; row: SubscriptionRow } | Exclude<DeliveryPlan, { status: "send" }>;
    const decision = this.ctx.storage.transactionSync((): Decision => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<SubscriptionRow>("SELECT * FROM event_subscription WHERE id = ?", subscriptionId).toArray()[0];
      if (!row || row.refresh_before <= now || row.name !== event.name) return { status: "gone" };
      if (event.month !== null && row.last_threshold_month !== null && row.last_threshold_month >= event.month) {
        return { status: "duplicate" };
      }
      const mark = sql
        .exec<{ state: string; at: number }>(
          "SELECT state, at FROM event_delivery WHERE subscription_id = ? AND event_id = ?",
          subscriptionId,
          event.eventId,
        )
        .toArray()[0];
      if (mark?.state === "delivered") return { status: "duplicate" };
      if (mark?.state === "sending" && mark.at + DELIVERY_LEASE_MS > now) return { status: "busy" };
      sql.exec(
        `INSERT INTO event_delivery (subscription_id, event_id, state, at) VALUES (?, ?, 'sending', ?)
         ON CONFLICT (subscription_id, event_id) DO UPDATE SET state = 'sending', at = excluded.at`,
        subscriptionId,
        event.eventId,
        now,
      );
      return { status: "send", row };
    });
    if (decision.status !== "send") return decision;
    // A fresh timestamp and signature on every attempt; the message ID is the
    // eventId, the same on every retry, as Standard Webhooks expects.
    const headers = await signedHeaders(decision.row.secret, event.eventId, subscriptionId, event.body, now);
    return { status: "send", url: decision.row.url, headers };
  }

  /**
   * Step two: records how the send went. Delivered: remember it (so any copy
   * is a duplicate), move the subscription's cursor, and for a monthly event
   * its month. Not delivered: drop the "sending" mark so a retry may send it.
   */
  async finishDelivery(
    subscriptionId: string,
    event: { eventId: string; month: string | null; cursor: string },
    delivered: boolean,
    now: number,
  ): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (!delivered) {
        sql.exec("DELETE FROM event_delivery WHERE subscription_id = ? AND event_id = ? AND state = 'sending'", subscriptionId, event.eventId);
        return;
      }
      sql.exec("UPDATE event_delivery SET state = 'delivered', at = ? WHERE subscription_id = ? AND event_id = ?", now, subscriptionId, event.eventId);
      sql.exec(
        `UPDATE event_subscription
            SET cursor = ?,
                last_threshold_month = CASE WHEN ? IS NULL THEN last_threshold_month
                                            ELSE max(coalesce(last_threshold_month, ''), ?) END
          WHERE id = ?`,
        event.cursor,
        event.month,
        event.month,
        subscriptionId,
      );
    });
    await this.scheduleAlarm();
  }

  // --- Storage helpers (private: not callable over RPC) -----------------------

  /** Deletes a subscription and the record of what it was sent. True if it existed. */
  private deleteSubscription(id: string): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM event_delivery WHERE subscription_id = ?", id);
    return sql.exec("DELETE FROM event_subscription WHERE id = ?", id).rowsWritten > 0;
  }

}

function toInfo(row: SubscriptionRow): SubscriptionInfo {
  return {
    id: row.id,
    name: row.name as EventName,
    arguments: JSON.parse(row.arguments) as SubscriptionArguments,
    url: row.url,
    refreshBefore: row.refresh_before,
    cursor: row.cursor,
  };
}
