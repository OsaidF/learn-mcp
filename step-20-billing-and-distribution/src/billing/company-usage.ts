import { DurableObject } from "cloudflare:workers";
import { effectivePlan, Meter, PLANS, type PlanId, PlanSnapshot, type Usage, usageMonth } from "./plans";

/**
 * CompanyUsage: one Durable Object per COMPANY (step 20), named org:<orgId>.
 *
 * It holds the two things the plan check on every tool call needs, so that
 * check never has to wake Neon:
 * - a copy of the company's plan (plan_snapshot). Neon's company_plans table
 *   is the source of truth; the Stripe webhook pushes each change here
 *   (setPlan), and a company with no copy yet is filled from Neon once.
 * - this month's usage of each meter (usage), for the whole company. Every
 *   member's calls count against the same allowance, because the company is
 *   what pays.
 *
 * Why a Durable Object (the same reasons as UserState, step 11): it runs one
 * request at a time over its own SQLite storage, so "check the limit, then
 * add one" can't race. Twenty calls arriving at once are counted one after
 * the other, and the 21st past the limit is refused, never let through.
 * KV could be a minute stale; module memory is gone between requests.
 *
 * Who it belongs to is decided by its NAME alone, built by companyUsage()
 * (./company-usage-stub.ts) from the verified company ID. No method takes a
 * company ID, so no tool argument can reach another company's counters.
 *
 * Every method is synchronous SQL inside transactionSync: no await between the
 * read and the write that depends on it, and a throw rolls everything back.
 */

/** Plans from least to most, to tell a downgrade from an upgrade. */
const RANK: Record<PlanId, number> = { free: 0, pro: 1, team: 2 };

export type ConsumeResult =
  /** Counted. remaining: what is left of each meter this call used. */
  | { status: "allowed"; plan: PlanId; remaining: Usage; month: string }
  /** Not counted, nothing done: this meter would go over its monthly limit. */
  | { status: "refused"; plan: PlanId; meter: Meter; limit: number; used: number; requested: number }
  /** This object has no copy of the plan yet: read it from Neon, setPlan, and ask again. */
  | { status: "no_plan" };

export type UsageReport = {
  snapshot: PlanSnapshot | null;
  /** "YYYY-MM" (UTC). */
  month: string;
  used: Record<Meter, number>;
};

type SnapshotRow = {
  plan: string;
  status: string;
  current_period_end: string | null;
  version: number;
  downgraded_at: number | null;
};

export class CompanyUsage extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Created on first use; safe to repeat after every eviction.
    // - plan_snapshot: at most one row (id = 1). version is the "created" time
    //   of the Stripe event that set it (0 for a copy read from Neon with no
    //   event), so an older push can never overwrite a newer one.
    //   downgraded_at: when the plan in force last went DOWN (ms), so
    //   background work started before then knows to stop.
    // - usage: one row per month and meter.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS plan_snapshot (
        id                 INTEGER PRIMARY KEY CHECK (id = 1),
        plan               TEXT NOT NULL,
        status             TEXT NOT NULL,
        current_period_end TEXT,
        version            INTEGER NOT NULL,
        downgraded_at      INTEGER
      );
      CREATE TABLE IF NOT EXISTS usage (
        month TEXT NOT NULL,
        meter TEXT NOT NULL,
        used  INTEGER NOT NULL CHECK (used >= 0),
        PRIMARY KEY (month, meter)
      );
    `);
  }

  /** The stored copy of the plan, or null if there is none yet. */
  private snapshot(): (PlanSnapshot & { version: number; downgradedAt: number | null }) | null {
    const row = this.ctx.storage.sql.exec<SnapshotRow>("SELECT plan, status, current_period_end, version, downgraded_at FROM plan_snapshot WHERE id = 1").toArray()[0];
    if (!row) return null;
    const parsed = PlanSnapshot.parse({ plan: row.plan, status: row.status, currentPeriodEnd: row.current_period_end });
    return { ...parsed, version: row.version, downgradedAt: row.downgraded_at };
  }

  private usedThisMonth(month: string): Record<Meter, number> {
    const used: Record<Meter, number> = { calls: 0, searches: 0, reports: 0, import_rows: 0 };
    for (const row of this.ctx.storage.sql.exec<{ meter: string; used: number }>("SELECT meter, used FROM usage WHERE month = ?", month)) {
      const meter = Meter.safeParse(row.meter);
      if (meter.success) used[meter.data] = row.used;
    }
    return used;
  }

  /**
   * Stores the company's plan, unless this object already has one from a
   * newer Stripe event. Equal versions are applied, so pushing the same Neon
   * row again (a redelivered webhook) is harmless. Returns whether it applied.
   */
  setPlan(snapshot: PlanSnapshot, version: number, now: number = Date.now()): { applied: boolean } {
    const next = PlanSnapshot.parse(snapshot);
    return this.ctx.storage.transactionSync(() => {
      const current = this.snapshot();
      if (current && version < current.version) return { applied: false };
      // A move to a smaller plan in force (including a cancellation) is
      // remembered, so a report or import started before it stops (planEndedSince).
      const downgraded = current !== null && RANK[effectivePlan(next)] < RANK[effectivePlan(current)];
      const downgradedAt = downgraded ? now : (current?.downgradedAt ?? null);
      this.ctx.storage.sql.exec(
        `INSERT INTO plan_snapshot (id, plan, status, current_period_end, version, downgraded_at) VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET plan = excluded.plan, status = excluded.status,
           current_period_end = excluded.current_period_end, version = excluded.version, downgraded_at = excluded.downgraded_at`,
        next.plan,
        next.status,
        next.currentPeriodEnd,
        version,
        downgradedAt,
      );
      return { applied: true };
    });
  }

  /**
   * The plan check and the count, in one step: if every meter this call uses
   * stays within the plan's monthly limit, add the call to all of them;
   * otherwise add nothing and say which meter is used up.
   */
  consume(usage: Usage, now: number = Date.now()): ConsumeResult {
    return this.ctx.storage.transactionSync(() => {
      const current = this.snapshot();
      if (!current) return { status: "no_plan" as const };
      const plan = effectivePlan(current);
      const limits = PLANS[plan].limits;
      const month = usageMonth(now);
      const used = this.usedThisMonth(month);

      const entries = Object.entries(usage).filter(([, amount]) => amount !== undefined && amount > 0) as [Meter, number][];
      for (const [meter, amount] of entries) {
        if (used[meter] + amount > limits[meter]) {
          return { status: "refused" as const, plan, meter, limit: limits[meter], used: used[meter], requested: amount };
        }
      }
      const remaining: Usage = {};
      for (const [meter, amount] of entries) {
        this.ctx.storage.sql.exec(
          `INSERT INTO usage (month, meter, used) VALUES (?, ?, ?)
           ON CONFLICT (month, meter) DO UPDATE SET used = used + excluded.used`,
          month,
          meter,
          amount,
        );
        remaining[meter] = limits[meter] - used[meter] - amount;
      }
      return { status: "allowed" as const, plan, remaining, month };
    });
  }

  /**
   * Gives back what consume() counted, for a call that turned out to do
   * nothing: it failed, or it only asked the user to confirm first (the
   * confirmed retry is counted on its own). Only the month it was counted in,
   * and never below zero, so a release can't create allowance.
   */
  release(usage: Usage, month: string): void {
    this.ctx.storage.transactionSync(() => {
      for (const [meter, amount] of Object.entries(usage) as [Meter, number | undefined][]) {
        if (!amount || amount <= 0) continue;
        this.ctx.storage.sql.exec("UPDATE usage SET used = max(0, used - ?) WHERE month = ? AND meter = ?", amount, month, meter);
      }
    });
  }

  /** The plan copy and this month's usage, for get_my_plan. Counts nothing. */
  report(now: number = Date.now()): UsageReport {
    const current = this.snapshot();
    const month = usageMonth(now);
    return {
      snapshot: current ? { plan: current.plan, status: current.status, currentPeriodEnd: current.currentPeriodEnd } : null,
      month,
      used: this.usedThisMonth(month),
    };
  }

  /**
   * Has the plan in force gone down since `startedAt` (ms)? Background work
   * (an import, a report) asks before each consequential step, so a
   * cancellation stops it instead of letting it finish on a plan the company
   * no longer pays for.
   */
  planEndedSince(startedAt: number): boolean {
    const current = this.snapshot();
    return current?.downgradedAt !== null && current?.downgradedAt !== undefined && current.downgradedAt >= startedAt;
  }
}
