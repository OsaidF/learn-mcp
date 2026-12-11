// The auth database's index of Stripe Checkout sessions (D1 migration 0004):
// which company each session, and the subscription it became, belongs to.
//
// The webhook arrives with no signed-in company. This index is how it finds
// one: from the server's OWN record, written by change_plan for a signed-in
// admin, never from the event's metadata or client_reference_id. The webhook
// then also checks that company's own Neon record of the session
// (billing_checkout_sessions) before it changes anything.

export type CheckoutIndexRow = { sessionId: string; orgId: string; plan: "pro" | "team"; subscriptionId: string | null };

/** Records a new Checkout session against the company that created it. */
export async function indexCheckout(db: D1Database, row: { sessionId: string; orgId: string; createdBy: string; plan: "pro" | "team" }): Promise<void> {
  await db
    .prepare('insert into "billing_checkouts" ("session_id", "org_id", "created_by", "plan") values (?, ?, ?, ?)')
    .bind(row.sessionId, row.orgId, row.createdBy, row.plan)
    .run();
}

/** The company a Checkout session was created for, or null if this server never created it. */
export async function checkoutBySession(db: D1Database, sessionId: string): Promise<CheckoutIndexRow | null> {
  return db
    .prepare('select "session_id" as sessionId, "org_id" as orgId, "plan", "subscription_id" as subscriptionId from "billing_checkouts" where "session_id" = ?')
    .bind(sessionId)
    .first<CheckoutIndexRow>();
}

/** The Checkout session a subscription came from, or null if none is recorded yet. */
export async function checkoutBySubscription(db: D1Database, subscriptionId: string): Promise<CheckoutIndexRow | null> {
  return db
    .prepare('select "session_id" as sessionId, "org_id" as orgId, "plan", "subscription_id" as subscriptionId from "billing_checkouts" where "subscription_id" = ?')
    .bind(subscriptionId)
    .first<CheckoutIndexRow>();
}

/**
 * Notes the customer and subscription Stripe made from a session. Only fills
 * them in once: a session's subscription never changes, so a second event
 * naming another one is ignored (and logged by the caller).
 */
export async function linkSubscription(db: D1Database, sessionId: string, customerId: string | null, subscriptionId: string): Promise<boolean> {
  const result = await db
    .prepare(
      `update "billing_checkouts" set "customer_id" = coalesce("customer_id", ?), "subscription_id" = ?, "completed_at" = coalesce("completed_at", ?)
        where "session_id" = ? and ("subscription_id" is null or "subscription_id" = ?)`,
    )
    .bind(customerId, subscriptionId, Date.now(), sessionId, subscriptionId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}
