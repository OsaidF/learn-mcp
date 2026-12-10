import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EVENTS_EXTENSION } from "../src/events/catalog";
import { consumeEvents } from "../src/events/consumer";
import { decodeCursor, encodeCursor } from "../src/events/log";
import { callbackUrlProblem, parseSecret, signature } from "../src/events/webhook";
import { env } from "cloudflare:workers";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool, rpc2026, callConfirmed } from "./mcp";
import { type Connection, connect } from "./oauth";
import { fakeMessage } from "./queue";

// Events (step 15): order.created recorded with its order, the monthly target
// checked through the events queue, events/poll reading the log, and a signed
// webhook delivery that is sent once however often its message arrives.
//
// Erin's company has one customer and two products. Its monthly target is
// 150: one 81.00 order doesn't reach it, the second does.

let erin: Connection;
const EVENTS_CAPS = { extensions: { [EVENTS_EXTENSION]: {} } };
// A Standard Webhooks secret: whsec_ + base64 of 32 bytes.
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)))}`;
const CALLBACK = "https://hooks.example-receiver.com/mcp-events";

/** What the fake webhook receiver was sent. */
type Received = { url: string; headers: Headers; body: string };
const received: Received[] = [];

beforeAll(async () => {
  erin = await connect();
  if (!hasDatabase) return;
  await asOwner([
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [erin.orgId] },
    { text: "insert into customers (org_id, name, email, city) values ($1, 'Harbor Lane Café', 'buyer@harborlane.test', 'Seattle')", params: [erin.orgId] },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, category_id, p.name, p.price from categories, (values ('Widget', 10.00), ('Gadget', 25.50)) as p (name, price)
              where org_id = $1`,
      params: [erin.orgId],
    },
  ]);
  const saved = await callConfirmed(erin.accessToken, "update_company_settings", {
    currency: "PKR",
    fiscal_year_start_month: 7,
    sales_threshold: 1000,
    monthly_sales_target: 150,
  });
  expect(saved.isError, saved.content[0]?.text).toBeFalsy();

  // A stand-in for the subscriber's webhook receiver: answers the verification
  // challenge and records every delivery. Only calls to its own host are faked.
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(CALLBACK)) return realFetch(input, init);
    const body = String(init?.body ?? "");
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
    received.push({ url, headers: new Headers(init?.headers), body });
    return new Response(null, { status: 204 });
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (!hasDatabase) return;
  await asOwner(
    ["events", "event_subscriptions", "order_items", "orders", "products", "customers", "categories", "company_settings"].map((table) => ({
      text: `delete from ${table} where org_id = $1`,
      params: [erin.orgId],
    })),
  );
});

const ORDER = { customer: "Harbor Lane Café", items: [{ product: "Widget", quantity: 3 }, { product: "Gadget", quantity: 2 }] }; // 81.00

async function waitFor<T>(check: () => Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found !== undefined) return found;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe("events: the pieces that need no database", () => {
  it("advertises the extension in server/discover", async () => {
    const discover = await rpc2026<{ capabilities: { extensions: Record<string, unknown> } }>(erin.accessToken, "server/discover", {}, EVENTS_CAPS);
    expect(discover.result?.capabilities.extensions).toHaveProperty(EVENTS_EXTENSION);
  });

  it("lists both events with poll and webhook delivery", async () => {
    const listed = await rpc2026<{ events: { name: string; delivery: string[] }[] }>(erin.accessToken, "events/list", {}, EVENTS_CAPS);
    expect(listed.result?.events.map((e) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll", "webhook"]],
      ["sales.threshold_reached", ["poll", "webhook"]],
    ]);
  });

  it("refuses push delivery with the extension's Unsupported error", async () => {
    const stream = await rpc2026(erin.accessToken, "events/stream", { name: "order.created", arguments: {} }, EVENTS_CAPS);
    expect(stream.error?.code).toBe(-32026);
  });

  it("makes opaque cursors and refuses ones it didn't make", () => {
    expect(decodeCursor(encodeCursor(42))).toBe(42);
    expect(decodeCursor("not-a-cursor")).toBeNull();
    expect(decodeCursor(btoa("v2:42"))).toBeNull();
  });

  it("accepts only https callbacks on public host names", () => {
    expect(callbackUrlProblem(CALLBACK)).toBeNull();
    for (const bad of ["http://hooks.example-receiver.com/x", "https://127.0.0.1/x", "https://[::1]/x", "https://localhost/x", "https://intranet/x", "https://a:b@hooks.example-receiver.com/x", "https://hooks.example-receiver.com:8443/x"]) {
      expect(callbackUrlProblem(bad), bad).not.toBeNull();
    }
  });

  it("signs the Standard Webhooks way (the specification's test vector)", async () => {
    // From the Standard Webhooks specification's reference test.
    const key = parseSecret("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")!;
    const signed = await signature(key, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(signed).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
    expect(parseSecret("whsec_short")).toBeNull();
    expect(parseSecret("sk_live_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")).toBeNull();
  });
});

describe.skipIf(!hasDatabase)("events: emitting and delivering", () => {
  let start = "";

  it("polls from now with a null cursor", async () => {
    const polled = await rpc2026<{ events: unknown[]; cursor: string; truncated: boolean }>(
      erin.accessToken,
      "events/poll",
      { name: "order.created", arguments: {}, cursor: null },
      EVENTS_CAPS,
    );
    expect(polled.result).toMatchObject({ events: [], truncated: false });
    start = polled.result!.cursor;
  });

  it("subscribes a webhook after the receiver answers the challenge", async () => {
    const subscribed = await rpc2026<{ id: string; refreshBefore: string }>(
      erin.accessToken,
      "events/subscribe",
      { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: SECRET }, cursor: null },
      EVENTS_CAPS,
    );
    expect(subscribed.error).toBeUndefined();
    expect(subscribed.result?.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(Date.parse(subscribed.result!.refreshBefore)).toBeGreaterThan(Date.now());
    // The index row in Neon has no URL and no secret.
    const [row] = await ownerRows("select * from event_subscriptions where org_id = $1", [erin.orgId]);
    expect(Object.keys(row!).sort()).toEqual(["arguments", "expires_at", "name", "org_id", "subscription_id", "user_id"]);
  });

  it("records order.created with the order, and delivers it, signed, through the queue", async () => {
    const created = await callTool(erin.accessToken, "create_order", ORDER);
    expect(created.isError, created.content[0]?.text).toBeFalsy();
    const orderNumber = (created.structuredContent as { order_number: string }).order_number;

    const [event] = await ownerRows("select event_id, name, data from events where org_id = $1 and name = 'order.created'", [erin.orgId]);
    expect(event?.data).toEqual({
      orderNumber,
      orderDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      customerName: "Harbor Lane Café",
      total: 81,
      currency: "PKR",
      source: "create_order",
    });

    // events/poll from the earlier cursor sees it.
    const polled = await rpc2026<{ events: { eventId: string; data: { orderNumber: string } }[] }>(
      erin.accessToken,
      "events/poll",
      { name: "order.created", arguments: {}, cursor: start },
      EVENTS_CAPS,
    );
    expect(polled.result?.events.map((e) => e.data.orderNumber)).toEqual([orderNumber]);

    // The queue consumer delivers it to the webhook: one POST, signed with the subscriber's secret.
    const delivery = await waitFor(async () => received.find((r) => r.headers.get("webhook-id") === event!.event_id), "the webhook delivery");
    expect(JSON.parse(delivery.body)).toMatchObject({ eventId: event!.event_id, name: "order.created", data: { orderNumber } });
    const expected = await signature(parseSecret(SECRET)!, event!.event_id as string, Number(delivery.headers.get("webhook-timestamp")), delivery.body);
    expect(delivery.headers.get("webhook-signature")).toBe(expected);
    expect(delivery.headers.get("X-MCP-Subscription-Id")).toMatch(/^sub_/);
  });

  it("sends nothing twice when the same delivery message arrives again", async () => {
    const [event] = await ownerRows("select event_id from events where org_id = $1 and name = 'order.created'", [erin.orgId]);
    const [sub] = await ownerRows("select subscription_id from event_subscriptions where org_id = $1", [erin.orgId]);
    const before = received.length;
    const copy = fakeMessage({
      v: 1,
      kind: "event.deliver",
      envelope: { orgId: erin.orgId, userId: erin.userId, requestId: crypto.randomUUID() },
      subscriptionId: sub!.subscription_id,
      eventId: event!.event_id,
      name: "order.created",
    });
    await consumeEvents([copy], env.AUTH_DB);
    expect(copy.acked).toBe(true);
    expect(received.length).toBe(before);
  });

  it("records no event for an order that wasn't saved", async () => {
    const refused = await callTool(erin.accessToken, "create_order", { customer: "Harbor Lane Café", items: [{ product: "Nope", quantity: 1 }] });
    expect(refused.isError).toBe(true);
    const [{ n }] = (await ownerRows("select count(*)::int as n from events where org_id = $1", [erin.orgId])) as [{ n: number }];
    expect(n).toBe(1);
  });

  it("emits sales.threshold_reached once when the month crosses the target", async () => {
    const second = await callTool(erin.accessToken, "create_order", ORDER); // 162.00 this month, over 150
    expect(second.isError, second.content[0]?.text).toBeFalsy();
    const month = new Date().toISOString().slice(0, 7);
    const crossing = await waitFor(async () => {
      const [row] = await ownerRows("select data from events where org_id = $1 and name = 'sales.threshold_reached'", [erin.orgId]);
      return row?.data as Record<string, unknown> | undefined;
    }, "the threshold event");
    expect(crossing).toEqual({ month, total: 162, threshold: 150, currency: "PKR", orderCount: 2 });

    // Checking again, as a retried or repeated message would, records nothing new.
    const again = fakeMessage({ v: 1, kind: "threshold.check", envelope: { orgId: erin.orgId, userId: erin.userId, requestId: crypto.randomUUID() }, month });
    await consumeEvents([again], env.AUTH_DB);
    expect(again.acked).toBe(true);
    const rows = await ownerRows("select 1 from events where org_id = $1 and name = 'sales.threshold_reached'", [erin.orgId]);
    expect(rows).toHaveLength(1);
  });
});

// The example flow (step 15, prompt 5): an event arrives, its follow-up says
// what to call, and that call opens the orders table widget or starts a report
// task. These run after the tests above, on the events they created.
describe.skipIf(!hasDatabase)("events lead to a widget or a task", () => {
  type Polled = { events: { name: string; data: Record<string, unknown>; _meta: Record<string, { tool: string; arguments: Record<string, string>; shows: string; askFirst: boolean }> }[] };
  const pollAll = async (name: string) =>
    (await rpc2026<Polled>(erin.accessToken, "events/poll", { name, arguments: {}, cursor: encodeCursor(0) }, EVENTS_CAPS)).result!.events;

  it("order.created suggests list_orders for that day, which shows the order in the orders table widget", async () => {
    const [event] = await pollAll("order.created");
    const followUp = event!._meta["stockroom/followUp"]!;
    expect(followUp).toMatchObject({
      tool: "list_orders",
      arguments: { start_date: event!.data.orderDate, end_date: event!.data.orderDate },
      shows: "orders_table_widget",
      askFirst: false,
    });

    // The model makes that call as it is...
    const listed = await callTool(erin.accessToken, followUp.tool, followUp.arguments);
    expect(listed.isError, listed.content[0]?.text).toBeFalsy();
    expect(JSON.stringify(listed.structuredContent)).toContain(String(event!.data.orderNumber));
    // ...and list_orders is linked to the orders table widget (MCP Apps).
    const tools = await rpc2026<{ tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] }>(erin.accessToken, "tools/list");
    expect(tools.result?.tools.find((t) => t.name === "list_orders")?._meta?.ui?.resourceUri).toMatch(/^ui:\/\/.*orders/);
  });

  it("sales.threshold_reached suggests a report for that month, which a Tasks client gets as a task", async () => {
    const [event] = await pollAll("sales.threshold_reached");
    const followUp = event!._meta["stockroom/followUp"]!;
    const month = String(event!.data.month);
    expect(followUp).toMatchObject({
      tool: "generate_sales_report",
      arguments: { from_month: month, to_month: month },
      shows: "sales_report_task",
      askFirst: true,
    });

    // After the user says yes: the same call, from a client that supports Tasks, answers with a task to follow.
    const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
    const started = await rpc2026<{ resultType: string; taskId: string; status: string }>(
      erin.accessToken,
      "tools/call",
      { name: followUp.tool, arguments: followUp.arguments },
      TASKS,
    );
    expect(started.error).toBeUndefined();
    expect(started.result).toMatchObject({ resultType: "task", taskId: expect.any(String) });
  });

  it("builds follow-ups only from checked fields, never from the customer's name", async () => {
    const [event] = await pollAll("order.created");
    const args = JSON.stringify(event!._meta["stockroom/followUp"]!.arguments);
    expect(args).not.toContain("Harbor Lane");
  });
});
