import { DurableObject } from "cloudflare:workers";
import { DRAFT_MAX_LINES, type DraftChange, type StoredDraft } from "../schemas/draft";

/**
 * UserState: one Durable Object per signed-in user, per company.
 *
 * It holds the small pieces of state that must survive between tool calls and
 * stay exactly right under concurrent calls: the user's draft order and their
 * write rate-limit counter, with an alarm that throws away a draft nobody has
 * changed for 24 hours. Business records never live here: a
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

// A draft nobody has changed for this long is thrown away by the object's
// alarm. Looking at it (view_draft) doesn't count as a change.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// How long submit_draft may hold the draft while it saves the order in Neon.
// Long enough for a slow database; short enough that a crashed submit frees
// the draft soon after.
const SUBMIT_LEASE_MS = 60_000;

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
    `);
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
    // Every change pushes the clean-up back to 24 hours from now. An object
    // has one alarm, and setting it again replaces the old time, so there is
    // never more than one pending. Awaited before the reply: the tool only
    // hears "saved" once the alarm is stored too.
    if (result.ok) await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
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
    // No draft, nothing to clean up: cancel the pending alarm, so the object
    // isn't woken in 24 hours for nothing.
    if (result.ok && result.cleared) await this.ctx.storage.deleteAlarm();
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
    if (emptied) await this.ctx.storage.deleteAlarm();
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
    const next = this.ctx.storage.transactionSync((): number | null => {
      this.ctx.storage.sql.exec("DELETE FROM write_call WHERE at <= ?", now - WRITE_WINDOW_MS);
      const header = this.readHeader();
      if (!header) return null;
      if (this.isSubmitting(header, now)) return header.submitting_until;
      const expiresAt = header.updated_at + DRAFT_TTL_MS;
      if (expiresAt <= now) {
        this.deleteDraft();
        return null;
      }
      return expiresAt;
    });
    // Alarms don't repeat by themselves: set the next one only if a draft remains.
    if (next !== null) await this.ctx.storage.setAlarm(next);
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
