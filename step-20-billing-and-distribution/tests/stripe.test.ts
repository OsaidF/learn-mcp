import { env, exports } from "cloudflare:workers";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasDatabase, ownerRows } from "./db";
import { callTool, rpc2026, type ToolResult } from "./mcp";
import { BASE, type Connection, connect, connectTo } from "./oauth";
import { fakeStripe, stripeCalls, subscriptions } from "./stripe-fake";

// Stripe (step 20): change_plan and the signed webhook, attacked.
//
// Stripe's API is replaced by a fake at fetch (api.stripe.com only), so the
// tests need no Stripe account and no network. Webhook events are signed with
// the test STRIPE_WEBHOOK_SECRET (vitest.config.ts) exactly as Stripe signs
// them, through the SDK's own test helper.

beforeEach(() => {
  stripeCalls.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStripe);
});
afterEach(() => vi.restoreAllMocks());

// --- helpers -------------------------------------------------------------------

const signer = new Stripe("sk_test_signer_only");
const now = () => Math.floor(Date.now() / 1000);
// Shaped like Stripe's own IDs (prefix_ then letters and digits), which the tables check.
const randomId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

/** Sends an event to the webhook, signed with `secret` (the real one unless a test forges it). */
async function deliver(event: Record<string, unknown>, secret = env.STRIPE_WEBHOOK_SECRET): Promise<Response> {
  const payload = JSON.stringify({ object: "event", livemode: false, api_version: "2026-11-18.endive", ...event });
  const signature = await signer.webhooks.generateTestHeaderStringAsync({ payload, secret, cryptoProvider: Stripe.createSubtleCryptoProvider() });
  return exports.default.fetch(new Request(`${BASE}/stripe/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signature }, body: payload }));
}

function subscription(id: string, plan: "pro" | "team", status = "active", customer = "cus_Test1") {
  return { id, object: "subscription", status, customer, items: { object: "list", data: [{ id: `si_${id}`, price: { id: `price_${plan}`, lookup_key: `stockroom_${plan}_monthly` }, current_period_end: now() + 30 * 86_400 }] } };
}

/** checkout.session.completed, as Stripe sends it once the first payment went through. */
function checkoutCompleted(sessionId: string, subscriptionId: string, created: number, extra: Record<string, unknown> = {}) {
  return {
    id: randomId("evt"),
    type: "checkout.session.completed",
    created,
    data: { object: { id: sessionId, object: "checkout.session", mode: "subscription", payment_status: "paid", status: "complete", subscription: subscriptionId, customer: "cus_Test1", ...extra } },
  };
}

function subscriptionEvent(type: "updated" | "deleted", sub: Record<string, unknown>, created: number) {
  return { id: randomId("evt"), type: `customer.subscription.${type}`, created, data: { object: sub } };
}

/** change_plan through a client without URL elicitation: the plain link. Returns the session the fake made. */
async function startCheckout(admin: Connection, plan: "pro" | "team" = "pro"): Promise<string> {
  const result = await callTool(admin.accessToken, "change_plan", { plan });
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  expect(result.structuredContent).toMatchObject({ status: "open_link", requestedPlan: plan });
  const created = stripeCalls.find((c) => c.method === "POST" && c.path === "/v1/checkout/sessions");
  expect(created).toBeDefined();
  return String(result.structuredContent!.url).split("/").pop()!;
}

const planOf = async (who: Connection) => (await callTool(who.accessToken, "get_my_plan")).structuredContent as { plan: string; status: string };

async function adminAndMember() {
  const [admin, member] = await Promise.all([connect({ plan: "free" }), connect({ plan: "free" })]);
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), admin.orgId, member.userId, Date.now())
    .run();
  return { admin, member: await connectTo(member, admin.orgId) };
}

// --- without Neon ----------------------------------------------------------------

describe("change_plan and the webhook: refusals that need no database", () => {
  it("refuses a member who isn't an admin, before anything reaches Stripe", async () => {
    const { member } = await adminAndMember();
    const result = await callTool(member.accessToken, "change_plan", { plan: "pro" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("only company admins can change the company's plan");
    expect(stripeCalls).toHaveLength(0);
  });

  it("rejects an unsigned, forged or altered event with 400 and does nothing", async () => {
    const event = checkoutCompleted("cs_test_forged", "sub_test_forged", now());
    const forged = await deliver(event, "whsec_not_the_real_secret_at_all_0000000000");
    expect(forged.status).toBe(400);

    const unsigned = await exports.default.fetch(new Request(`${BASE}/stripe/webhook`, { method: "POST", body: JSON.stringify(event) }));
    expect(unsigned.status).toBe(400);

    // A real signature over different bytes.
    const payload = JSON.stringify(event);
    const signature = await signer.webhooks.generateTestHeaderStringAsync({ payload, secret: env.STRIPE_WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
    const altered = await exports.default.fetch(new Request(`${BASE}/stripe/webhook`, { method: "POST", headers: { "Stripe-Signature": signature }, body: payload.replace("paid", "PAID") }));
    expect(altered.status).toBe(400);
    expect(stripeCalls).toHaveLength(0);
  });

  it("answers 200 and changes nothing for a session this server never created", async () => {
    const response = await deliver(checkoutCompleted("cs_test_never_created_here", "sub_test_never", now()));
    expect(response.status).toBe(200);
    expect(stripeCalls).toHaveLength(0);
  });

  it("serves the plans page and the return page without any payment form or script", async () => {
    const plans = await exports.default.fetch(new Request(`${BASE}/plans`));
    expect(plans.status).toBe(200);
    const html = await plans.text();
    expect(html).toContain("$29/month");
    expect(html).toContain("$99/month");
    expect(html).not.toMatch(/<script|<form|<input/i);
    expect(plans.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const done = await exports.default.fetch(new Request(`${BASE}/billing/done?result=paid`));
    expect(await done.text()).toContain("Payment received");
  });
});

// --- with Neon -------------------------------------------------------------------

describe.skipIf(!hasDatabase)("change_plan and the signed webhook", () => {
  it("creates the Checkout session on the server and records it against the signed-in company, in Neon and in the index", async () => {
    const admin = await connect({ plan: "free" });
    const sessionId = await startCheckout(admin, "pro");

    const create = stripeCalls.find((c) => c.path === "/v1/checkout/sessions")!;
    expect(create.body.get("mode")).toBe("subscription");
    expect(create.body.get("line_items[0][price]")).toBe("price_stockroom_pro_monthly");
    expect(create.body.get("success_url")).toBe("http://localhost:8787/billing/done?result=paid");

    const [neon] = await ownerRows("select org_id, created_by, plan, completed_at from billing_checkout_sessions where session_id = $1", [sessionId]);
    expect(neon).toMatchObject({ org_id: admin.orgId, created_by: admin.userId, plan: "pro", completed_at: null });
    const indexed = await env.AUTH_DB.prepare("select org_id, plan from billing_checkouts where session_id = ?").bind(sessionId).first();
    expect(indexed).toEqual({ org_id: admin.orgId, plan: "pro" });
    // Nothing changes until Stripe says so.
    expect(await planOf(admin)).toMatchObject({ plan: "free" });
  });

  it("takes the company only from the token: a company ID slipped into the arguments is ignored", async () => {
    const [admin, victim] = await Promise.all([connect({ plan: "free" }), connect({ plan: "free" })]);
    const { result } = await rpc2026<ToolResult>(admin.accessToken, "tools/call", { name: "change_plan", arguments: { plan: "pro", org_id: victim.orgId } });
    expect(result?.isError, result?.content[0]?.text).toBeFalsy();
    const sessionId = String(result!.structuredContent!.url).split("/").pop()!;
    expect(stripeCalls.find((c) => c.path === "/v1/checkout/sessions")?.body.get("client_reference_id")).toBe(admin.orgId);
    expect((await env.AUTH_DB.prepare("select org_id from billing_checkouts where session_id = ?").bind(sessionId).first())?.org_id).toBe(admin.orgId);
    expect(await ownerRows("select 1 from billing_checkout_sessions where org_id = $1", [victim.orgId])).toHaveLength(0);
  });

  it("applies a paid checkout to the company that created it, never the company named in metadata or client_reference_id", async () => {
    const [a, b] = await Promise.all([connect({ plan: "free" }), connect({ plan: "free" })]);
    const sessionId = await startCheckout(a, "pro");
    const subId = randomId("sub");
    subscriptions.set(subId, subscription(subId, "pro"));

    const response = await deliver(checkoutCompleted(sessionId, subId, now(), { client_reference_id: b.orgId, metadata: { org_id: b.orgId, orgId: b.orgId } }));
    expect(response.status).toBe(200);
    expect(await planOf(a)).toMatchObject({ plan: "pro", status: "active" });
    expect(await planOf(b)).toMatchObject({ plan: "free" });
    expect(await ownerRows("select 1 from company_plans where org_id = $1", [b.orgId])).toHaveLength(0);
  });

  it("processes each event once: a redelivery changes nothing, even after a newer change", async () => {
    const admin = await connect({ plan: "free" });
    const sessionId = await startCheckout(admin, "pro");
    const subId = randomId("sub");
    subscriptions.set(subId, subscription(subId, "pro"));
    const t = now();
    const paid = checkoutCompleted(sessionId, subId, t);

    expect((await deliver(paid)).status).toBe(200);
    expect((await deliver(paid)).status).toBe(200);
    expect(await ownerRows("select event_id from stripe_events where org_id = $1 and event_id = $2", [admin.orgId, paid.id])).toHaveLength(1);
    expect(await planOf(admin)).toMatchObject({ plan: "pro" });

    // Canceled later; the old "paid" event arriving again must not bring Pro back.
    expect((await deliver(subscriptionEvent("deleted", subscription(subId, "pro", "canceled"), t + 10))).status).toBe(200);
    expect(await planOf(admin)).toMatchObject({ plan: "free", status: "canceled" });
    expect((await deliver(paid)).status).toBe(200);
    expect(await planOf(admin)).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("ignores an event older than the plan change already applied", async () => {
    const admin = await connect({ plan: "free" });
    const sessionId = await startCheckout(admin, "pro");
    const subId = randomId("sub");
    subscriptions.set(subId, subscription(subId, "pro"));
    const t = now();
    await deliver(checkoutCompleted(sessionId, subId, t));

    // Upgraded to Team at t+20, then a delayed "still Pro" update from t+10 arrives.
    expect((await deliver(subscriptionEvent("updated", subscription(subId, "team"), t + 20))).status).toBe(200);
    expect((await deliver(subscriptionEvent("updated", subscription(subId, "pro"), t + 10))).status).toBe(200);
    expect(await planOf(admin)).toMatchObject({ plan: "team", status: "active" });
    const [row] = await ownerRows("select plan, applied_event_created from company_plans where org_id = $1", [admin.orgId]);
    expect(row).toMatchObject({ plan: "team" });
    expect(Number(row!.applied_event_created)).toBe(t + 20);
  });

  it("ignores a subscription event for a subscription none of its checkouts produced", async () => {
    const admin = await connect({ plan: "free" });
    await startCheckout(admin, "pro");
    expect((await deliver(subscriptionEvent("updated", subscription(randomId("sub"), "team"), now()))).status).toBe(200);
    expect(await planOf(admin)).toMatchObject({ plan: "free" });
  });

  it("sends the user to Stripe through URL elicitation, then reports only what Stripe confirmed", async () => {
    const admin = await connect({ plan: "free" });
    const URL_MODE = { elicitation: { url: {} } };
    const call = async (who: Connection, retry: Record<string, unknown> = {}) =>
      (await rpc2026<ToolResult & { resultType?: string; requestState?: string; inputRequests?: Record<string, { params: { mode: string; url: string; elicitationId: string } }> }>(
        who.accessToken, "tools/call", { name: "change_plan", arguments: { plan: "pro" }, ...retry }, URL_MODE,
      )).result!;

    const asked = await call(admin);
    expect(asked.resultType).toBe("input_required");
    const request = asked.inputRequests!.stripe!.params;
    expect(request.mode).toBe("url");
    expect(request.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(request.elicitationId).toBeTruthy();
    const retry = { requestState: asked.requestState, inputResponses: { stripe: { action: "accept" } } };

    // "I paid" before Stripe says so changes nothing.
    expect((await call(admin, retry)).structuredContent).toMatchObject({ status: "pending", plan: "free" });

    // The same state from another company's admin is refused.
    const other = await connect({ plan: "free" });
    const stolen = await call(other, retry);
    expect(stolen.isError).toBe(true);
    expect(stolen.content[0]!.text).toContain("Refused");

    const sessionId = request.url.split("/").pop()!;
    const subId = randomId("sub");
    subscriptions.set(subId, subscription(subId, "pro"));
    await deliver(checkoutCompleted(sessionId, subId, now()));
    expect((await call(admin, retry)).structuredContent).toMatchObject({ status: "changed", plan: "pro" });
  });

  it("sends a company that already pays to the customer portal, never a second Checkout", async () => {
    const admin = await connect({ plan: "free" });
    const sessionId = await startCheckout(admin, "pro");
    const subId = randomId("sub");
    subscriptions.set(subId, subscription(subId, "pro"));
    await deliver(checkoutCompleted(sessionId, subId, now()));

    stripeCalls.length = 0;
    const result = await callTool(admin.accessToken, "change_plan", { plan: "team" });
    expect(result.structuredContent).toMatchObject({ status: "open_link", url: "https://billing.stripe.com/p/session/test_portal" });
    expect(stripeCalls.some((c) => c.path === "/v1/checkout/sessions")).toBe(false);
    expect(stripeCalls.find((c) => c.path === "/v1/billing_portal/sessions")?.body.get("customer")).toBe("cus_Test1");
  });
});
