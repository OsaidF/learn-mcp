import Stripe from "stripe";
import type { PlanChange } from "../db/billing";
import type { PaidPlanId } from "./plans";

// Stripe, in TEST MODE only for this step. Payment happens on Stripe's own
// pages (Checkout, the customer portal), never in the chat or a widget: the
// server only creates sessions and listens to Stripe's signed webhook.
//
// Prices are found by LOOKUP KEY, not by ID, so no price ID lives in config
// and scripts/stripe-setup.ts can create them in any Stripe account. The
// webhook maps a subscription back to a plan by the same keys.

export const PRICE_LOOKUP_KEYS: Record<PaidPlanId, string> = {
  pro: "stockroom_pro_monthly",
  team: "stockroom_team_monthly",
};

/** Marks the customer portal configuration scripts/stripe-setup.ts creates. */
export const PORTAL_CONFIG_APP = "stockroom-inventory";

export class StripeNotConfigured extends Error {}

/**
 * The Stripe client, from the STRIPE_SECRET_KEY Wrangler secret. Refuses
 * anything but a test-mode key: this step never touches real money.
 */
export function stripeClient(secretKey: string | undefined): Stripe {
  if (!secretKey) throw new StripeNotConfigured("STRIPE_SECRET_KEY is not set.");
  if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("rk_test_")) {
    throw new StripeNotConfigured("STRIPE_SECRET_KEY is not a test-mode key (sk_test_ or rk_test_). This step runs in Stripe test mode only.");
  }
  // The Workers build of the SDK makes its requests with fetch and checks
  // signatures with Web Crypto: no Node.js APIs needed.
  return new Stripe(secretKey, { maxNetworkRetries: 1, timeout: 10_000 });
}

/** The active monthly price of a plan, found by its lookup key. */
export async function priceIdFor(stripe: Stripe, plan: PaidPlanId): Promise<string> {
  const { data } = await stripe.prices.list({ lookup_keys: [PRICE_LOOKUP_KEYS[plan]], active: true, limit: 1 });
  const price = data[0];
  if (!price) throw new StripeNotConfigured(`No active Stripe price with lookup key ${PRICE_LOOKUP_KEYS[plan]}. Run npm run stripe:setup.`);
  return price.id;
}

/** Which plan a lookup key is for, or null for a price this server doesn't sell. */
export function planForLookupKey(key: string | null | undefined): PaidPlanId | null {
  for (const [plan, lookupKey] of Object.entries(PRICE_LOOKUP_KEYS) as [PaidPlanId, string][]) if (lookupKey === key) return plan;
  return null;
}

/** The customer portal configuration made by scripts/stripe-setup.ts, or undefined to use the account's default. */
export async function portalConfiguration(stripe: Stripe): Promise<string | undefined> {
  const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 20 });
  return data.find((c) => c.metadata?.app === PORTAL_CONFIG_APP)?.id;
}

/**
 * What a subscription means for the company's plan, or null if it grants
 * nothing yet (incomplete: the first payment hasn't gone through) or is for a
 * price this server doesn't sell.
 *
 *   active, trialing                       -> active
 *   past_due                                -> past_due (still allowed while Stripe retries)
 *   canceled, unpaid, incomplete_expired    -> canceled (the company is on Free)
 */
export function planChangeFrom(subscription: Stripe.Subscription, deleted = false): PlanChange | null {
  const item = subscription.items.data[0];
  const plan = planForLookupKey(item?.price.lookup_key);
  if (!plan) return null;
  const status = deleted
    ? "canceled"
    : subscription.status === "active" || subscription.status === "trialing"
      ? "active"
      : subscription.status === "past_due"
        ? "past_due"
        : subscription.status === "canceled" || subscription.status === "unpaid" || subscription.status === "incomplete_expired"
          ? "canceled"
          : null;
  if (!status) return null;
  // Since Stripe API 2025-03-31 the billing period is on each item, not the subscription.
  const periodEnd = item?.current_period_end;
  return {
    plan,
    status,
    customerId: typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id,
    subscriptionId: subscription.id,
    currentPeriodEnd: typeof periodEnd === "number" ? new Date(periodEnd * 1000).toISOString() : null,
  };
}
