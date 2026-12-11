// Creates Stockroom's plans in YOUR Stripe account, in TEST MODE:
//   - one product per paid plan (Pro, Team), each with a monthly USD price
//     carrying a lookup key (stockroom_pro_monthly, stockroom_team_monthly);
//   - a customer portal configuration that lets a company admin switch
//     between Pro and Team, update the card and cancel at the period's end.
//
//   npm run stripe:setup        (reads STRIPE_SECRET_KEY from .dev.vars)
//
// Safe to run again: it finds what it made before by lookup key and metadata,
// and only creates what is missing. A price can't change once created, so if
// a plan's price in src/billing/plans.ts changes, this makes a new price and
// moves the lookup key to it (transfer_lookup_key); existing subscriptions
// keep the old price until they change plan.
//
// The Worker finds prices by lookup key, so no price ID goes into config.
import Stripe from "stripe";
import { PLANS, type PaidPlanId } from "../src/billing/plans.ts";
import { PORTAL_CONFIG_APP, PRICE_LOOKUP_KEYS } from "../src/billing/stripe.ts";

const key = process.env.STRIPE_SECRET_KEY;
if (!key || !key.startsWith("sk_test_")) {
  console.error("Set STRIPE_SECRET_KEY in .dev.vars to a TEST-mode secret key (sk_test_...). This step never uses a live key.");
  process.exit(1);
}
const stripe = new Stripe(key);
const paidPlans: PaidPlanId[] = ["pro", "team"];

async function ensurePlan(plan: PaidPlanId): Promise<{ product: string; price: string }> {
  const { name, priceUsd } = PLANS[plan];
  const lookupKey = PRICE_LOOKUP_KEYS[plan];
  const cents = priceUsd * 100;

  // The product: found by our metadata, so renaming it in the Dashboard is fine.
  const found = await stripe.products.search({ query: `metadata['stockroom_plan']:'${plan}'` });
  const product =
    found.data[0] ??
    (await stripe.products.create({
      name: `Stockroom ${name}`,
      description: `Stockroom sales assistant, ${name} plan (monthly limits in the plans page).`,
      metadata: { stockroom_plan: plan, app: PORTAL_CONFIG_APP },
    }));

  const { data: prices } = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
  const current = prices[0];
  if (current && current.unit_amount === cents && current.currency === "usd" && current.recurring?.interval === "month") {
    console.log(`${name}: product ${product.id}, price ${current.id} ($${priceUsd}/month) already set up.`);
    return { product: product.id, price: current.id };
  }
  const price = await stripe.prices.create({
    product: product.id,
    currency: "usd",
    unit_amount: cents,
    recurring: { interval: "month" },
    lookup_key: lookupKey,
    transfer_lookup_key: true,
    metadata: { stockroom_plan: plan },
  });
  console.log(`${name}: product ${product.id}, created price ${price.id} ($${priceUsd}/month, lookup key ${lookupKey}).`);
  return { product: product.id, price: price.id };
}

const plans = await Promise.all(paidPlans.map(ensurePlan));

// The customer portal: where an admin changes or cancels a plan, on Stripe's
// page. Switching plan is limited to our two products and prices.
const features: Stripe.BillingPortal.ConfigurationCreateParams.Features = {
  payment_method_update: { enabled: true },
  invoice_history: { enabled: true },
  subscription_cancel: { enabled: true, mode: "at_period_end" },
  subscription_update: {
    enabled: true,
    default_allowed_updates: ["price"],
    proration_behavior: "create_prorations",
    products: plans.map(({ product, price }) => ({ product, prices: [price] })),
  },
};
const { data: configs } = await stripe.billingPortal.configurations.list({ active: true, limit: 20 });
const existing = configs.find((c) => c.metadata?.app === PORTAL_CONFIG_APP);
if (existing) {
  await stripe.billingPortal.configurations.update(existing.id, { features });
  console.log(`Customer portal: updated configuration ${existing.id}.`);
} else {
  const created = await stripe.billingPortal.configurations.create({
    business_profile: { headline: "Stockroom: manage your plan" },
    features,
    metadata: { app: PORTAL_CONFIG_APP },
  });
  console.log(`Customer portal: created configuration ${created.id}.`);
}
console.log("Done. Next: add the webhook endpoint (see BILLING.md).");
