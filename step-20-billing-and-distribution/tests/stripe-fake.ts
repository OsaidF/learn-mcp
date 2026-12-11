// A fake Stripe API for the tests (step 20): answers what change_plan and the
// webhook call on api.stripe.com, records each call, and passes any other
// fetch through. Install it with
//   vi.spyOn(globalThis, "fetch").mockImplementation(fakeStripe)
// so no test needs a Stripe account or the network.

export type StripeCall = { method: string; path: string; body: URLSearchParams };
export const stripeCalls: StripeCall[] = [];
/** Subscriptions the fake "has", for subscriptions.retrieve. */
export const subscriptions = new Map<string, Record<string, unknown>>();
const realFetch = globalThis.fetch;

const list = (data: unknown[]) => ({ object: "list", data, has_more: false, url: "/v1/x" });
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function fakeStripe(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname !== "api.stripe.com") return realFetch(input, init);
  const call: StripeCall = { method: request.method, path: url.pathname, body: new URLSearchParams(request.method === "GET" ? url.search : await request.text()) };
  stripeCalls.push(call);

  if (call.method === "GET" && call.path === "/v1/prices") {
    const key = call.body.get("lookup_keys[0]") ?? call.body.get("lookup_keys[]");
    return reply(list([{ id: `price_${key}`, object: "price", lookup_key: key }]));
  }
  if (call.method === "POST" && call.path === "/v1/checkout/sessions") {
    const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    return reply({ id, object: "checkout.session", mode: "subscription", url: `https://checkout.stripe.com/c/pay/${id}`, expires_at: Math.floor(Date.now() / 1000) + 86_400 });
  }
  if (call.method === "GET" && call.path.startsWith("/v1/subscriptions/")) {
    const sub = subscriptions.get(call.path.split("/").pop()!);
    return sub ? reply(sub) : reply({ error: { type: "invalid_request_error", message: "No such subscription" } }, 404);
  }
  if (call.method === "GET" && call.path === "/v1/billing_portal/configurations") return reply(list([]));
  if (call.method === "POST" && call.path === "/v1/billing_portal/sessions") {
    return reply({ id: "bps_test", object: "billing_portal.session", url: "https://billing.stripe.com/p/session/test_portal" });
  }
  return reply({ error: { type: "invalid_request_error", message: `fake Stripe has no ${call.method} ${call.path}` } }, 404);
}
