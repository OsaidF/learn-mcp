import Stripe from "stripe";
import { applyStripeEvent, type ApplyOutcome, forBilling, type PlanChange } from "../db/billing";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { checkoutBySession, checkoutBySubscription, type CheckoutIndexRow, linkSubscription } from "./checkouts";
import { loadPlanSnapshot } from "./enforce";
import { planChangeFrom, StripeNotConfigured, stripeClient } from "./stripe";

// POST /stripe/webhook (step 20): how Stripe tells the server a company paid,
// changed plan or canceled. It sits OUTSIDE the /mcp token check (Stripe has
// no token), so everything rests on four rules:
//
// 1. SIGNATURE. The raw body is checked against the Stripe-Signature header
//    with STRIPE_WEBHOOK_SECRET (HMAC-SHA256 plus a timestamp tolerance, by
//    the official SDK) before anything is parsed or trusted. Unsigned or
//    altered: 400, nothing done.
// 2. THE COMPANY COMES FROM OUR RECORD. A Checkout session is looked up in
//    the index change_plan wrote for a signed-in owner (D1), and the change
//    is applied only if that company's own Neon record of the session exists
//    too. Metadata, client_reference_id and customer emails are never read:
//    an event can't name the company it changes.
// 3. ONCE. The event ID is stored with the change, in one transaction; a
//    redelivery changes nothing.
// 4. NEVER BACKWARDS. A change is applied only if the event is newer (Stripe's
//    `created`) than the one that set the plan now; an older event that
//    arrives late is recorded and ignored.
//
// After the Neon change, the company's CompanyUsage object gets the new plan
// at once (setPlan, with the event time as its version). If that push fails,
// the answer is 500 so Stripe retries; the retry is a "duplicate" for Neon
// but pushes again. So the check on every tool call sees the change within
// one delivery.
//
// The answer to Stripe is 200 for anything handled or deliberately ignored
// (an event this server doesn't use, a session it never created), so Stripe
// stops retrying; 5xx only when trying again could help.

/** Stripe's events are small; anything this big isn't one. */
const MAX_BODY_BYTES = 512 * 1024;

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return new Response("Too large", { status: 413 });
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing Stripe-Signature", { status: 400 });

  let stripe: Stripe;
  try {
    stripe = stripeClient(env.STRIPE_SECRET_KEY);
    if (!env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) throw new StripeNotConfigured("STRIPE_WEBHOOK_SECRET is missing or isn't a signing secret (it must start with whsec_).");
  } catch (error) {
    log.error("stripe webhook: not configured", describeForLog(error));
    return new Response("Billing is not configured", { status: 503 });
  }

  // The RAW body: the signature is over the exact bytes Stripe sent.
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return new Response("Too large", { status: 413 });
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(raw, signature, env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider());
  } catch {
    log.warn("stripe webhook: bad signature");
    return new Response("Invalid signature", { status: 400 });
  }
  if (event.livemode) {
    // This step is test mode only: a live event is never applied.
    log.error("stripe webhook: live-mode event refused", { eventId: event.id, type: event.type });
    return new Response("Live mode is not accepted here", { status: 400 });
  }

  const requestId = crypto.randomUUID();
  try {
    const found = await findChange(stripe, env.AUTH_DB, event);
    if (!found) {
      log.info("stripe webhook: ignored", { eventId: event.id, type: event.type, requestId });
      return new Response("ok");
    }
    const { row, change } = found;
    const company = { orgId: row.orgId, requestId };
    const outcome: ApplyOutcome = await forBilling(company, "write", (tx) =>
      applyStripeEvent(tx, { id: event.id, type: event.type, created: event.created }, row.sessionId, change),
    );
    log.info("stripe webhook: processed", { eventId: event.id, type: event.type, orgId: row.orgId, outcome, plan: change?.plan, status: change?.status, requestId });
    if (outcome === "unknown_session") return new Response("ok");
    // Applied, duplicate or stale: make the Durable Object match Neon (its version check ignores anything older).
    await loadPlanSnapshot(company);
    return new Response("ok");
  } catch (error) {
    log.error("stripe webhook: failed; Stripe will retry", { eventId: event.id, type: event.type, requestId, ...describeForLog(error) });
    return new Response("Try again", { status: 500 });
  }
}

/**
 * Which company an event is about (from our records only) and what it says
 * the plan now is. Null: not an event this server acts on, or not one of its
 * sessions or subscriptions.
 */
async function findChange(stripe: Stripe, db: D1Database, event: Stripe.Event): Promise<{ row: CheckoutIndexRow; change: PlanChange | null } | null> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object;
      if (session.mode !== "subscription" || !session.subscription) return null;
      if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") return null;
      // Our record of this session: written by change_plan for a signed-in owner. Not ours: ignored.
      const row = await checkoutBySession(db, session.id);
      if (!row) return null;
      const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
      const customerId = typeof session.customer === "string" ? session.customer : (session.customer?.id ?? null);
      if (!(await linkSubscription(db, session.id, customerId, subscriptionId))) {
        log.warn("stripe webhook: session already linked to another subscription", { eventId: event.id, orgId: row.orgId });
        return null;
      }
      // The subscription as Stripe has it now: its price says the plan, its item the paid period.
      const change = planChangeFrom(await stripe.subscriptions.retrieve(subscriptionId));
      return { row, change };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const subscription = event.data.object;
      // Only a subscription that came from one of our recorded sessions. One
      // that isn't linked yet is picked up by checkout.session.completed.
      const row = await checkoutBySubscription(db, subscription.id);
      if (!row) return null;
      const change = planChangeFrom(subscription, event.type === "customer.subscription.deleted");
      return change ? { row, change } : null;
    }
    default:
      // invoice.payment_failed and the like: Stripe also sends
      // customer.subscription.updated (status past_due, then unpaid or
      // canceled), which is what changes the plan.
      return null;
  }
}
