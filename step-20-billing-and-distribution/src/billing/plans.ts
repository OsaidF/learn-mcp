import { z } from "zod";

// The three plans (step 20, BILLING.md explains the numbers). Prices are
// set in Stripe; here are only what each plan ALLOWS, because the server, not
// Stripe and not the model, enforces them on every call.
//
// Limits are per company, per calendar month in UTC. A meter is something a
// tool call uses up; a tool can use several (find_products uses one call and
// one search). See TOOL_METERS in src/auth/scopes.ts.

export const PlanId = z.enum(["free", "pro", "team"]);
export type PlanId = z.infer<typeof PlanId>;

/** The plans a company can buy (Free has no Stripe price). */
export const PaidPlanId = z.enum(["pro", "team"]);
export type PaidPlanId = z.infer<typeof PaidPlanId>;

export const Meter = z.enum(["calls", "searches", "reports", "import_rows"]);
export type Meter = z.infer<typeof Meter>;

/** active: paid up. past_due: Stripe is retrying a failed renewal (still allowed). canceled: ended. */
export const PlanStatus = z.enum(["active", "past_due", "canceled"]);
export type PlanStatus = z.infer<typeof PlanStatus>;

export type PlanDefinition = {
  name: string;
  /** Monthly price in US dollars, for messages and the plans page. Stripe charges the real price. */
  priceUsd: number;
  /** Monthly allowance of each meter. */
  limits: Record<Meter, number>;
  /** How many people the company may have (checked by invite_member). Not monthly. */
  members: number;
};

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: { name: "Free", priceUsd: 0, limits: { calls: 300, searches: 50, reports: 1, import_rows: 0 }, members: 3 },
  pro: { name: "Pro", priceUsd: 29, limits: { calls: 5_000, searches: 1_000, reports: 10, import_rows: 10_000 }, members: 10 },
  team: { name: "Team", priceUsd: 99, limits: { calls: 25_000, searches: 5_000, reports: 50, import_rows: 100_000 }, members: 50 },
};

/** How each meter is named to a person ("all 300 tool calls"). */
export const METER_LABELS: Record<Meter, string> = {
  calls: "tool calls",
  searches: "searches",
  reports: "sales reports",
  import_rows: "imported order rows",
};

/** What one tool call uses. {} for the tools that are always free. */
export type Usage = Partial<Record<Meter, number>>;

/**
 * The plan as the per-call check sees it: which plan, and whether it is in
 * force. A canceled subscription leaves the company on Free (plan "free").
 */
export const PlanSnapshot = z.object({
  plan: PlanId,
  status: PlanStatus,
  /** When the paid period ends (ISO), or null on Free. For messages only. */
  currentPeriodEnd: z.string().nullable(),
});
export type PlanSnapshot = z.infer<typeof PlanSnapshot>;

/** A company with no billing row: Free, the safe minimum. */
export const FREE_SNAPSHOT: PlanSnapshot = { plan: "free", status: "active", currentPeriodEnd: null };

/** The plan whose limits apply: a canceled subscription counts as Free. */
export function effectivePlan(snapshot: PlanSnapshot): PlanId {
  return snapshot.status === "canceled" ? "free" : snapshot.plan;
}

/** The month usage is counted in, "YYYY-MM" in UTC. */
export function usageMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** When the month that contains `now` ends: 00:00 UTC on the 1st of the next month. */
export function monthResetsAt(now: number): Date {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

/** "December 2026", for messages. */
export function monthName(now: number): string {
  return new Date(now).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** "1 January 2027 at 00:00 UTC", for messages. */
export function resetDescription(now: number): string {
  const reset = monthResetsAt(now);
  return `${reset.toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })} at 00:00 UTC`;
}

/** The public plans page: outside the chat, never a checkout (book lesson 20.15). */
export function plansPageUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, "")}/plans`;
}
