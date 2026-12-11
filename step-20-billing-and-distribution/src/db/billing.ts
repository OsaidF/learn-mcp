import type { TenantContext } from "../tenant/context";
import { FREE_SNAPSHOT, type PlanSnapshot, PlanSnapshot as PlanSnapshotSchema } from "../billing/plans";
import { forTenant, type Mode, type Tx } from "./tenant";

/**
 * Billing rows (migration 0018) always live in the SHARED database, whatever
 * the company's tier: they are the operator's record of who pays, not the
 * company's business data. So this runs the usual forTenant transaction (the
 * company set by set_config, row-level security on) against the shared
 * tables, by handing it a shared-tier copy of the tenant. No new connection
 * code, and no tool ever learns where billing lives.
 */
export function forBilling<T>(company: Pick<TenantContext, "orgId" | "requestId">, mode: Mode, run: (tx: Tx) => Promise<T>): Promise<T> {
  const shared: TenantContext = { orgId: company.orgId, requestId: company.requestId, userId: "service-billing", role: "member", tier: "shared", dbBinding: null };
  return forTenant(shared, mode, run);
}

/** Records a Checkout session against the company (and admin) that created it. */
export async function recordCheckoutSession(tx: Tx, sessionId: string, createdBy: string, plan: "pro" | "team"): Promise<void> {
  await tx.queryForCompany("insert into billing_checkout_sessions (org_id, session_id, created_by, plan) values ($1, $2, $3, $4)", [sessionId, createdBy, plan]);
}

/** The company's Stripe customer and live subscription, if it has one (for the customer portal). */
export async function currentSubscription(tx: Tx): Promise<{ customerId: string; subscriptionId: string } | null> {
  const [row] = await tx.queryForCompany(
    `select stripe_customer_id, stripe_subscription_id from company_plans
      where org_id = $1 and status <> 'canceled' and stripe_customer_id is not null and stripe_subscription_id is not null`,
  );
  return row ? { customerId: String(row.stripe_customer_id), subscriptionId: String(row.stripe_subscription_id) } : null;
}

/** What a Stripe event says the company's plan now is. */
export type PlanChange = {
  plan: "pro" | "team";
  status: "active" | "past_due" | "canceled";
  customerId: string | null;
  subscriptionId: string;
  /** ISO 8601, or null if Stripe didn't say. */
  currentPeriodEnd: string | null;
};

export type ApplyOutcome =
  /** The plan was changed. */
  | "applied"
  /** This event was already processed: nothing changed. */
  | "duplicate"
  /** A newer event was already applied: this one is recorded but changes nothing. */
  | "stale"
  /** This company has no record of the session: nothing changed. */
  | "unknown_session";

/**
 * Applies one Stripe event to the company's plan, in the company's own
 * transaction (row-level security on), at most once and never backwards:
 *
 * 1. The company must have its own record of the Checkout session. A company
 *    that never started this checkout can't be changed by it, whatever the
 *    event says.
 * 2. The event ID is recorded; if it was already there, stop (Stripe retries
 *    until it gets a 2xx, so the same event can arrive twice).
 * 3. If a NEWER event (by Stripe's "created" time) was already applied, stop:
 *    a late "subscription updated" must never undo a cancellation after it.
 * 4. Otherwise write the plan, and mark the session completed.
 */
export async function applyStripeEvent(
  tx: Tx,
  event: { id: string; type: string; created: number },
  sessionId: string,
  change: PlanChange | null,
): Promise<ApplyOutcome> {
  const [session] = await tx.queryForCompany("select 1 from billing_checkout_sessions where org_id = $1 and session_id = $2", [sessionId]);
  if (!session) return "unknown_session";

  const [recorded] = await tx.queryForCompany(
    "insert into stripe_events (org_id, event_id, event_type) values ($1, $2, $3) on conflict (org_id, event_id) do nothing returning event_id",
    [event.id, event.type],
  );
  if (!recorded) return "duplicate";

  // Locked, so two events for one company are applied one after the other.
  const [current] = await tx.queryForCompany("select applied_event_created from company_plans where org_id = $1 for update");
  if (current && Number(current.applied_event_created) > event.created) return "stale";

  if (change) {
    await tx.queryForCompany(
      `insert into company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end, applied_event_created, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict (org_id) do update set plan = excluded.plan, status = excluded.status,
         stripe_customer_id = coalesce(excluded.stripe_customer_id, company_plans.stripe_customer_id),
         stripe_subscription_id = excluded.stripe_subscription_id, current_period_end = excluded.current_period_end,
         applied_event_created = excluded.applied_event_created, updated_at = now()`,
      [change.plan, change.status, change.customerId, change.subscriptionId, change.currentPeriodEnd, event.created],
    );
  }
  await tx.queryForCompany(
    "update billing_checkout_sessions set completed_at = coalesce(completed_at, now()) where org_id = $1 and session_id = $2",
    [sessionId],
  );
  return "applied";
}

/** The company's plan as stored in Neon, and the version (newest Stripe event) it reflects. No row: Free, version 0. */
export async function readCompanyPlan(tx: Tx): Promise<{ snapshot: PlanSnapshot; version: number }> {
  const [row] = await tx.queryForCompany(
    "select plan, status, current_period_end, applied_event_created from company_plans where org_id = $1",
  );
  if (!row) return { snapshot: FREE_SNAPSHOT, version: 0 };
  const end = row.current_period_end;
  const snapshot = PlanSnapshotSchema.parse({
    plan: row.plan,
    status: row.status,
    currentPeriodEnd: end instanceof Date ? end.toISOString() : end === null ? null : String(end),
  });
  return { snapshot, version: Number(row.applied_event_created) };
}
