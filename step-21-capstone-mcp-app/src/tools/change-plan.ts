import { env } from "cloudflare:workers";
import type { InputRequiredResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import type Stripe from "stripe";
import { z } from "zod";
import { indexCheckout } from "../billing/checkouts";
import { planAndUsage } from "../billing/enforce";
import { effectivePlan, PaidPlanId, PLANS, plansPageUrl } from "../billing/plans";
import { portalConfiguration, priceIdFor, StripeNotConfigured, stripeClient } from "../billing/stripe";
import { sealedStateCodec } from "../confirm/confirmation";
import { currentSubscription, forBilling, recordCheckoutSession } from "../db/billing";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { clientSupportsUrlElicitation } from "../confirm/capabilities";
import { getTenant, hasRole, type TenantContext } from "../tenant/context";
import { roleRequired, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// change_plan (step 20): the ONLY way to start paying, and it never takes
// payment itself. It creates a Stripe page for this company and sends the
// user there, outside the chat:
//
//   no subscription yet  -> a Checkout session (Stripe's payment page),
//                           recorded against the company in Neon and in the
//                           auth database's index BEFORE the link is shown,
//                           so the webhook can find the company from our own
//                           record, never from anything in the event.
//   a subscription       -> a customer portal session, where the owner
//                           switches Pro/Team or cancels. Never a second
//                           subscription for one company.
//
// How the link reaches the user:
//   URL-mode elicitation (the client declared elicitation.url): an
//     input_required result whose request opens the Stripe page; when the
//     client retries with our sealed requestState, the tool reports the plan
//     as the webhook left it. It never believes "I paid": only Stripe's
//     signed webhook changes the plan.
//   any other client: the same link as plain text.

const ChangePlanInput = z.object({
  plan: PaidPlanId.describe("The paid plan to move the company to: pro ($29/month) or team ($99/month). To go back to Free, cancel on the same page."),
});

const ChangePlanOutput = z
  .object({
    status: z
      .enum(["open_link", "already_on_plan", "changed", "pending"])
      .describe(
        "open_link: the user must open the link to pay or change the plan on Stripe's page. already_on_plan: nothing to do. " +
          "changed: Stripe confirmed the new plan. pending: Stripe hasn't confirmed a payment yet.",
      ),
    plan: z.string().describe("The plan the company is on now."),
    requestedPlan: PaidPlanId,
    url: z.url().nullable().describe("The Stripe page to open (status open_link), else null. Show it to the user as a link; never open it for them."),
    expiresAt: z.string().nullable().describe("When the payment link stops working (ISO 8601), if it does."),
  })
  .describe("What happened to the plan change.");
type ChangePlanOutput = z.infer<typeof ChangePlanOutput>;

/** The inputRequests key of the URL elicitation. */
const LINK_KEY = "stripe";
/** How long the sealed state of a link is good for: a Checkout session lasts 24 hours, but the chat turn doesn't. */
const LINK_TTL_SECONDS = 60 * 60;

const LinkState = z.object({ v: z.literal(1), plan: PaidPlanId });
type LinkState = z.infer<typeof LinkState>;

function linkCodec(key: string, tenant: TenantContext) {
  // Step 16's sealing helper, bound to the company and the owner: another user's retry can't read or reuse it.
  return sealedStateCodec<LinkState>(key, tenant, "stockroom.checkout.v1", LINK_TTL_SECONDS);
}

export function registerChangePlan(server: McpServer): void {
  server.registerTool(
    "change_plan",
    {
      title: "Upgrade or change the company's plan (owner only)",
      description:
        "Start upgrading this company to the Pro or Team plan, or change or cancel its paid plan. Only the company's owner may use it. " +
        "It doesn't charge anything itself: it gives a link to Stripe's own secure page, where the owner pays or manages the plan outside " +
        "this chat. Show the user the link and let them open it; never ask for card details in the chat. The plan changes only when Stripe " +
        "confirms the payment, usually within a minute; check with get_my_plan. Use it when the owner asks to upgrade, or after a call was " +
        "refused because a plan limit was reached and the user wants more. It doesn't count against the plan.",
      inputSchema: ChangePlanInput,
      outputSchema: ChangePlanOutput,
      // Not read-only (it creates a Stripe session and a record), not destructive (nothing changes until the user pays), open-world (Stripe).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit("change_plan", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "owner")) return roleRequired("owner", tenant.role, "change the company's plan");

      try {
        // A retry after the user came back from Stripe's page: report, never act again.
        const state = ctx.mcpReq.requestState<unknown>();
        if (state !== undefined || LINK_KEY in (ctx.mcpReq.inputResponses ?? {})) return await afterLink(ctx, tenant, input.plan, state);

        const { snapshot } = await planAndUsage(tenant);
        const current = effectivePlan(snapshot);
        if (current === input.plan && snapshot.status === "active") {
          return result({ status: "already_on_plan", plan: current, requestedPlan: input.plan, url: null, expiresAt: null },
            `This company is already on the ${PLANS[current].name} plan. Nothing was changed.`);
        }

        const stripe = stripeClient(env.STRIPE_SECRET_KEY);
        const subscription = await forBilling(tenant, "read", (tx) => currentSubscription(tx));
        const link = subscription
          ? await portalLink(stripe, subscription.customerId)
          : await checkoutLink(stripe, tenant, input.plan);

        const what = subscription
          ? `Stripe's billing page for this company, where the owner can switch to ${PLANS[input.plan].name} ($${PLANS[input.plan].priceUsd}/month) or cancel`
          : `Stripe's secure payment page for the ${PLANS[input.plan].name} plan ($${PLANS[input.plan].priceUsd}/month, Stripe test mode)`;
        log.info("change_plan: link created", { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, plan: input.plan, kind: subscription ? "portal" : "checkout" });

        if (clientSupportsUrlElicitation(ctx)) return await askToOpen(ctx, tenant, input.plan, link.url, what);
        return result(
          { status: "open_link", plan: current, requestedPlan: input.plan, url: link.url, expiresAt: link.expiresAt },
          `Nothing has been charged yet. Show the user this link to ${what}: ${link.url}\n` +
            "They pay or change the plan on that page, outside this chat; never ask for card details here. When they're done, " +
            "the plan changes as soon as Stripe confirms it (usually within a minute): check with get_my_plan.",
        );
      } catch (error) {
        if (error instanceof StripeNotConfigured) {
          log.error("change_plan: Stripe is not configured", { requestId: tenant.requestId, reason: error.message });
          return toolError("Paid plans aren't set up on this server yet, so nothing was done. Tell the user to contact the server's operator.");
        }
        log.error("change_plan: failed", { orgId: tenant.orgId, requestId: tenant.requestId, ...describeForLog(error) });
        return toolError("The plan change couldn't be started just now, and nothing was charged. Try again in a moment.");
      }
    },
  );
}

/**
 * A new Checkout session for this company. It is recorded (Neon, then the
 * auth database's index) before anyone sees the link: if recording fails,
 * the session is expired and no link is given, so nobody can pay for a
 * session the webhook couldn't trace back to its company.
 */
async function checkoutLink(stripe: Stripe, tenant: TenantContext, plan: PaidPlanId): Promise<{ url: string; expiresAt: string | null }> {
  const base = env.BETTER_AUTH_URL;
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: await priceIdFor(stripe, plan), quantity: 1 }],
    success_url: `${base}/billing/done?result=paid`,
    cancel_url: `${base}/billing/done?result=canceled`,
    // For people reading the Stripe Dashboard only. The webhook never trusts
    // it: it finds the company from the records written just below.
    client_reference_id: tenant.orgId,
  });
  if (!session.url) throw new Error("Stripe returned a Checkout session without a URL.");
  try {
    await forBilling(tenant, "write", (tx) => recordCheckoutSession(tx, session.id, tenant.userId, plan));
    await indexCheckout(env.AUTH_DB, { sessionId: session.id, orgId: tenant.orgId, createdBy: tenant.userId, plan });
  } catch (error) {
    await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
    throw error;
  }
  return { url: session.url, expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null };
}

/** The customer portal, for a company that already has a subscription. */
async function portalLink(stripe: Stripe, customerId: string): Promise<{ url: string; expiresAt: null }> {
  const configuration = await portalConfiguration(stripe);
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${env.BETTER_AUTH_URL}/billing/done?result=portal`,
    ...(configuration ? { configuration } : {}),
  });
  return { url: session.url, expiresAt: null };
}

/** URL mode: the client shows the user the link with our message, then retries with the sealed state. */
async function askToOpen(ctx: ServerContext, tenant: TenantContext, plan: PaidPlanId, url: string, what: string): Promise<InputRequiredResult> {
  const key = env.CONFIRMATION_KEY;
  if (typeof key !== "string" || key.length < 32) throw new StripeNotConfigured("CONFIRMATION_KEY is missing or too short.");
  const sealed = await linkCodec(key, tenant).mint({ v: 1, plan }, ctx);
  return {
    resultType: "input_required",
    inputRequests: {
      [LINK_KEY]: {
        method: "elicitation/create",
        params: {
          mode: "url",
          elicitationId: crypto.randomUUID(),
          url,
          message: `Open ${what}. You pay or change the plan there, outside this chat; nothing is charged until you confirm on Stripe's page.`,
        },
      },
    },
    requestState: sealed,
  } as unknown as InputRequiredResult;
}

/** After the link: what Stripe has confirmed so far. The user's word that they paid changes nothing. */
async function afterLink(ctx: ServerContext, tenant: TenantContext, requested: PaidPlanId, state: unknown) {
  const key = env.CONFIRMATION_KEY;
  let opened: LinkState | null = null;
  if (typeof state === "string" && typeof key === "string" && key.length >= 32) {
    try {
      opened = LinkState.parse(await linkCodec(key, tenant).verify(state, ctx));
    } catch {
      opened = null;
    }
  }
  if (!opened || opened.plan !== requested) {
    log.warn("change_plan: retry with a missing or foreign state", { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId });
    return toolError("Refused: this retry of change_plan doesn't carry a link this server gave you, so nothing was done. Call change_plan again with only the plan to get a new link.");
  }
  const { snapshot } = await planAndUsage(tenant);
  const plan = effectivePlan(snapshot);
  if (plan === requested && snapshot.status === "active") {
    return result({ status: "changed", plan, requestedPlan: requested, url: null, expiresAt: null },
      `Stripe confirmed it: this company is now on the ${PLANS[plan].name} plan. Its new limits apply from now; see get_my_plan.`);
  }
  return result({ status: "pending", plan, requestedPlan: requested, url: null, expiresAt: null },
    `Stripe hasn't confirmed a change yet, so the company is still on the ${PLANS[plan].name} plan. If the user finished on Stripe's ` +
      `page, it usually arrives within a minute: check with get_my_plan. If they closed the page, nothing was charged. Plans: ${plansPageUrl(env.BETTER_AUTH_URL)}`);
}

function result(structured: ChangePlanOutput, text: string) {
  return { content: [{ type: "text" as const, text }], structuredContent: structured };
}
