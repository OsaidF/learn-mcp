import { DurableObject } from "cloudflare:workers";
import type { EventName } from "../events/catalog";
import { signedHeaders } from "../events/webhook";
import { DRAFT_MAX_LINES, type DraftChange, type StoredDraft } from "../schemas/draft";

/**
 * UserState: one Durable Object per signed-in user, per company.
 *
 * It holds the small pieces of state that must survive between tool calls and
 * stay exactly right under concurrent calls: the user's draft order and their
 * write rate-limit counter, with an alarm that throws away a draft nobody has
 * changed for 24 hours. From step 15 it also holds the user's webhook
 * subscriptions to events (the callback URL and secret, which never leave
 * this object) and which events each one has already been sent, so a queue
 * message delivered twice sends nothing twice. Business records never live here: a
 * submitted order goes to Neon, which stays the source of truth.
 *
 * Why a Durable Object, not module memory, KV or Neon:
 * - The /mcp handler is stateless (createMcpHandler builds a fresh McpServer per
 *   request), and any isolate anywhere may serve the next call, so memory
 *   can't hold anything between calls (book lesson 17.4).
 * - KV can be up to a minute stale in other locations: two quick calls could
 *   both read an old draft.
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

// A draft nobody has changed for this long is thrown away by the object's
// alarm. Looking at it (view_draft) doesn't count as a change.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// How long submit_draft may hold the draft while it saves the order in Neon.
// Long enough for a slow database; short enough that a crashed submit frees
// the draft soon after.
const SUBMIT_LEASE_MS = 60_000;

// Events (step 15). How long one delivery may hold its "sending" mark before
// another copy of the same queue message may try again (so a crashed consumer
// frees it). Longer than the 10-second webhook timeout.
const DELIVERY_LEASE_MS = 60_000;
// How long a sent event is remembered, to recognise a late duplicate. Queue
// retries end within an hour; a week is generous.
export const DELIVERY_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

/** Why a draft change was refused, in words the model can act on. */
const BUSY =
  "The draft is being submitted right now, so it can't change. Wait a few seconds, then call view_draft: " +
  "if it's empty, the order was saved (list_orders shows it).";

export type DraftUpdate = {
  /** Replaces the draft's customer; undefined keeps it. */
  customer?: string;
  /** Replaces the draft's date (YYYY-MM-DD); undefined keeps it. */
  orderDate?: string;
  /** Each sets one product's quantity; 0 removes the product. */
  items: DraftChange[];
};

export type DraftResult = { ok: true; draft: StoredDraft } | { ok: false; problem: string };

export type SubmitClaim = { status: "claimed" | "busy" | "changed" | "empty" };

export type WriteLimitCheck =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number };

type DraftRow = {
  customer: string | null;
  order_date: string | null;
  version: number;
  updated_at: number;
  submitting_until: number | null;
};
type LineRow = { product_key: string; product: string; quantity: number; position: number };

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

/** Products are matched case-insensitively, as create_order matches them in Neon. */
function productKey(product: string): string {
  return product.trim().toLowerCase();
}

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The object's own tables, created on first use. Runs on every start (after
    // each eviction too), so every statement must be safe to repeat.
    // - draft:      at most one row (id = 1): the draft's header.
    // - draft_line: one row per product, keyed case-insensitively.
    // - meta:       counters that must outlive a cleared draft (draft_version),
    //               so a version number is never reused.
    // - write_call: when each recent write-tool call was let through (ms), for
    //               the rate limit. Never more than WRITE_LIMIT rows.
    // - event_subscription: the user's webhook subscriptions (step 15). The
    //               secret signs deliveries and never leaves this object.
    //               last_threshold_month: the newest month whose
    //               sales.threshold_reached it was sent, so a month goes out once.
    // - event_delivery: which events each subscription has been sent
    //               ('delivered') or is being sent ('sending', until a lease
    //               runs out). The duplicate check for queue redeliveries.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        id               INTEGER PRIMARY KEY CHECK (id = 1),
        customer         TEXT,
        order_date       TEXT,
        version          INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        submitting_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS draft_line (
        product_key TEXT PRIMARY KEY,
        product     TEXT NOT NULL,
        quantity    INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 10000),
        position    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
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

  // --- The draft order ------------------------------------------------------

  /** The current draft, or null if there is none. */
  getDraft(): StoredDraft | null {
    return this.readDraft();
  }

  /**
   * Changes the draft (creating it if needed): sets the customer and date if
   * given, and sets each item's quantity (0 removes the product). All of it
   * or none of it: a refused change leaves the draft exactly as it was.
   */
  async addToDraft(update: DraftUpdate, now: number): Promise<DraftResult> {
    const result = this.ctx.storage.transactionSync((): DraftResult => {
      const header = this.readHeader();
      if (header && this.isSubmitting(header, now)) return { ok: false, problem: BUSY };

      // Work out the new lines in memory first, so the line limit is checked
      // before anything is written.
      const lines = new Map(this.readLines().map((line) => [line.product_key, line]));
      let nextPosition = Math.max(0, ...[...lines.values()].map((line) => line.position)) + 1;
      for (const change of update.items) {
        const key = productKey(change.product);
        const existing = lines.get(key);
        if (change.quantity === 0) {
          lines.delete(key);
        } else {
          const position = existing?.position ?? nextPosition++;
          lines.set(key, { product_key: key, product: change.product.trim(), quantity: change.quantity, position });
        }
      }
      if (lines.size > DRAFT_MAX_LINES) {
        return {
          ok: false,
          problem:
            `That would make ${lines.size} products, and an order can have at most ${DRAFT_MAX_LINES}. ` +
            "The draft is unchanged. Submit this order first, or remove some products (quantity 0).",
        };
      }

      const sql = this.ctx.storage.sql;
      sql.exec(
        `INSERT INTO draft (id, customer, order_date, version, updated_at, submitting_until)
         VALUES (1, ?, ?, ?, ?, NULL)
         ON CONFLICT (id) DO UPDATE SET customer = excluded.customer, order_date = excluded.order_date,
           version = excluded.version, updated_at = excluded.updated_at, submitting_until = NULL`,
        update.customer ?? header?.customer ?? null,
        update.orderDate ?? header?.order_date ?? null,
        this.nextVersion(),
        now,
      );
      sql.exec("DELETE FROM draft_line");
      for (const line of lines.values()) {
        sql.exec(
          "INSERT INTO draft_line (product_key, product, quantity, position) VALUES (?, ?, ?, ?)",
          line.product_key,
          line.product,
          line.quantity,
          line.position,
        );
      }
      return { ok: true, draft: this.readDraft()! };
    });
    // Every change pushes the draft's clean-up back to 24 hours from now. An
    // object has ONE alarm, shared with the event subscriptions, so it is set
    // to whichever deadline comes first (scheduleAlarm). Awaited before the
    // reply: the tool only hears "saved" once the alarm is stored too.
    if (result.ok) await this.scheduleAlarm();
    return result;
  }

  /** Throws the draft away. Refused while it is being submitted. */
  async clearDraft(now: number): Promise<{ ok: true; cleared: boolean } | { ok: false; problem: string }> {
    const result = this.ctx.storage.transactionSync(() => {
      const header = this.readHeader();
      if (!header) return { ok: true as const, cleared: false };
      if (this.isSubmitting(header, now)) return { ok: false as const, problem: BUSY };
      this.deleteDraft();
      return { ok: true as const, cleared: true };
    });
    // No draft, nothing of the draft's to clean up: the alarm moves to the next
    // other deadline, or is cancelled, so the object isn't woken for nothing.
    if (result.ok && result.cleared) await this.scheduleAlarm();
    return result;
  }

  // --- Submitting the draft ---------------------------------------------------
  //
  // Saving the order happens in Neon, outside this object, and while the
  // Worker waits for Neon other calls can reach this object. So submit_draft
  // works in three moves:
  //   1. claimForSubmit(version): only if the draft is still the one it
  //      checked, hold it for SUBMIT_LEASE_MS. Edits, clears and a second
  //      submit are refused meanwhile, so one draft can't become two orders.
  //   2. Save the order in Neon.
  //   3. finishSubmit(version) empties the draft once the order is saved, or
  //      releaseSubmit(version) frees it unchanged if saving failed.

  claimForSubmit(version: number, now: number): SubmitClaim {
    return this.ctx.storage.transactionSync((): SubmitClaim => {
      const header = this.readHeader();
      if (!header) return { status: "empty" };
      if (this.isSubmitting(header, now)) return { status: "busy" };
      if (header.version !== version) return { status: "changed" };
      this.ctx.storage.sql.exec("UPDATE draft SET submitting_until = ? WHERE id = 1", now + SUBMIT_LEASE_MS);
      return { status: "claimed" };
    });
  }

  /**
   * The order is saved: empty the draft, but only if it is still the version
   * that was saved. If the lease ran out and the draft changed meanwhile, keep
   * it (the user's new lines aren't in the order) and say so.
   */
  async finishSubmit(version: number): Promise<boolean> {
    const emptied = this.ctx.storage.transactionSync(() => {
      const header = this.readHeader();
      if (!header) return true;
      if (header.version !== version) {
        this.ctx.storage.sql.exec("UPDATE draft SET submitting_until = NULL WHERE id = 1");
        return false;
      }
      this.deleteDraft();
      return true;
    });
    if (emptied) await this.scheduleAlarm();
    return emptied;
  }

  /** Saving failed: free the draft, unchanged, so it can be fixed and submitted again. */
  releaseSubmit(version: number): void {
    this.ctx.storage.sql.exec("UPDATE draft SET submitting_until = NULL WHERE id = 1 AND version = ?", version);
  }

  // --- Clean-up alarm ----------------------------------------------------------

  /**
   * Runs when the alarm set by addToDraft goes off, even if the object has
   * been asleep (evicted) since: the runtime starts it again, runs the
   * constructor (which only creates tables if missing), then this method.
   *
   * Alarms are delivered at least once, and a failed run is retried, so this
   * must be safe to run any number of times. It decides everything from
   * storage, never from the fact that it fired:
   * - no draft:                     nothing to do (already cleared or submitted);
   * - draft being submitted:        don't touch it; look again when the hold ends;
   * - untouched for 24 hours:       throw it away;
   * - changed since the alarm was set (normally re-armed by that change, but a
   *   late or repeated delivery can still arrive): re-arm for 24 hours after
   *   the last change.
   * It also forgets rate-limit stamps that have left the window.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM write_call WHERE at <= ?", now - WRITE_WINDOW_MS);
      sql.exec("DELETE FROM call_stamp WHERE at <= ?", now - LONGEST_WINDOW_MS);
      const header = this.readHeader();
      if (header && !this.isSubmitting(header, now) && header.updated_at + DRAFT_TTL_MS <= now) this.deleteDraft();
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
   * there is none: the draft's clean-up (or the end of a submit's hold), the
   * first subscription to lapse, and the oldest sent event to forget.
   */
  private async scheduleAlarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const header = this.readHeader();
    const draftDeadline = header ? (header.submitting_until ?? header.updated_at + DRAFT_TTL_MS) : null;
    const { lapse } = sql.exec<{ lapse: number | null }>("SELECT min(refresh_before) AS lapse FROM event_subscription").one();
    const { oldest } = sql.exec<{ oldest: number | null }>("SELECT min(at) AS oldest FROM event_delivery").one();
    const deadlines = [draftDeadline, lapse, oldest === null ? null : oldest + DELIVERY_MEMORY_MS].filter(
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

  private readHeader(): DraftRow | null {
    return (
      this.ctx.storage.sql
        .exec<DraftRow>("SELECT customer, order_date, version, updated_at, submitting_until FROM draft WHERE id = 1")
        .toArray()[0] ?? null
    );
  }

  private readLines(): LineRow[] {
    return this.ctx.storage.sql
      .exec<LineRow>("SELECT product_key, product, quantity, position FROM draft_line ORDER BY position")
      .toArray();
  }

  private readDraft(): StoredDraft | null {
    const header = this.readHeader();
    if (!header) return null;
    return {
      customer: header.customer,
      order_date: header.order_date,
      lines: this.readLines().map(({ product, quantity }) => ({ product, quantity })),
      updated_at: new Date(header.updated_at).toISOString(),
      version: header.version,
    };
  }

  private isSubmitting(header: DraftRow, now: number): boolean {
    return header.submitting_until !== null && header.submitting_until > now;
  }

  /** Deletes a subscription and the record of what it was sent. True if it existed. */
  private deleteSubscription(id: string): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM event_delivery WHERE subscription_id = ?", id);
    return sql.exec("DELETE FROM event_subscription WHERE id = ?", id).rowsWritten > 0;
  }

  private deleteDraft(): void {
    this.ctx.storage.sql.exec("DELETE FROM draft_line");
    this.ctx.storage.sql.exec("DELETE FROM draft");
  }

  /** A version number never used before in this object, even across cleared drafts. */
  private nextVersion(): number {
    const row = this.ctx.storage.sql
      .exec<{ value: number }>(
        `INSERT INTO meta (key, value) VALUES ('draft_version', 1)
         ON CONFLICT (key) DO UPDATE SET value = value + 1
         RETURNING value`,
      )
      .one();
    return row.value;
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
