import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EVENTS_EXTENSION } from "../src/events/catalog";
import { consumeEvents } from "../src/events/consumer";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { rpc2026 } from "./mcp";
import { type Connection, connect, connectTo } from "./oauth";
import { fakeMessage } from "./queue";

// AUTHORITY AT RUN TIME, for event deliveries (step 16; AGENTS.md
// "Authority at run time"). A webhook delivery runs long after the request
// that subscribed, so the events consumer re-checks the subscriber's CURRENT
// membership in D1 right before each send (src/events/consumer.ts, deliver).
//
// The same rule's other mid-run tests live beside the work they cover:
//   - imports:  tests/order-import.test.ts  "authority at run time" (removed, and demoted to member)
//   - reports:  tests/sales-report.test.ts  (approver demoted before publish; starter removed before publish)
//               tests/sales-report-task.test.ts (starter removed while the report waits for confirmation)
//
// Here: Sam, an admin of the company, subscribes to order.created. Two events
// are recorded straight into the log (not through create_order, so the real
// queue sends nothing on its own and each delivery below is the only one).

const EVENTS_CAPS = { extensions: { [EVENTS_EXTENSION]: {} } };
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => 32 - i)))}`;
const CALLBACK = "https://hooks.mid-run-receiver.com/mcp-events";
const received: { body: string }[] = [];

let admin: Connection;
let sam: Connection; // Sam's connection to the admin's company
let subscriptionId = "";
const eventIds = [0, 1].map(() => `evt_${crypto.randomUUID().replace(/-/g, "")}`);

const role = (userId: string, orgId: string) =>
  env.AUTH_DB.prepare("select role from member where userId = ? and organizationId = ?").bind(userId, orgId).first<{ role: string }>();

/** One event.deliver message for Sam's subscription, handled by the real consumer. */
async function deliver(eventId: string) {
  const message = fakeMessage({
    v: 1,
    kind: "event.deliver",
    envelope: { orgId: admin.orgId, userId: sam.userId, requestId: crypto.randomUUID() },
    subscriptionId,
    eventId,
    name: "order.created",
  });
  await consumeEvents([message], env.AUTH_DB);
  return message;
}

const deliveriesOf = (eventId: string) => received.filter((r) => (JSON.parse(r.body) as { eventId?: string }).eventId === eventId);

describe.skipIf(!hasDatabase)("event deliveries re-check the subscriber right before each send", () => {
  beforeAll(async () => {
    admin = await connect();
    const someone = await connect();
    await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'admin', ?)")
      .bind(crypto.randomUUID(), admin.orgId, someone.userId, Date.now())
      .run();
    sam = await connectTo(someone, admin.orgId);

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(CALLBACK)) return realFetch(input, init);
      const body = String(init?.body ?? "");
      const parsed = JSON.parse(body) as { type?: string; challenge?: string };
      if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
      received.push({ body });
      return new Response(null, { status: 204 });
    });

    const subscribed = await rpc2026<{ id: string }>(
      sam.accessToken,
      "events/subscribe",
      { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: SECRET }, cursor: null },
      EVENTS_CAPS,
    );
    expect(subscribed.error, JSON.stringify(subscribed.error)).toBeUndefined();
    subscriptionId = subscribed.result!.id;

    await asOwner(
      eventIds.map((eventId, i) => ({
        text: "insert into events (org_id, seq, event_id, name, data) values ($1, $2, $3, 'order.created', $4::jsonb)",
        params: [
          admin.orgId,
          i + 1,
          eventId,
          JSON.stringify({ orderNumber: `SO-${2001 + i}`, orderDate: "2026-12-01", customerName: "Mid-Run Traders", total: 10, currency: null, source: "create_order" }),
        ],
      })),
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!hasDatabase) return;
    await asOwner(["events", "event_subscriptions"].map((table) => ({ text: `delete from ${table} where org_id = $1`, params: [admin.orgId] })));
  });

  it("still delivers to a subscriber DEMOTED from admin to member: receiving events needs membership only", async () => {
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?").bind(sam.userId, admin.orgId).run();
    expect((await role(sam.userId, admin.orgId))?.role).toBe("member");

    const message = await deliver(eventIds[0]!);
    expect([message.acked, message.retried]).toEqual([true, null]);
    expect(deliveriesOf(eventIds[0]!)).toHaveLength(1);
  });

  it("sends nothing once the subscriber is REMOVED mid-run, and ends their subscriptions", async () => {
    await env.AUTH_DB.prepare("delete from member where userId = ? and organizationId = ?").bind(sam.userId, admin.orgId).run();

    const message = await deliver(eventIds[1]!);
    // Acked, not retried: losing access won't change on a retry.
    expect([message.acked, message.retried]).toEqual([true, null]);
    expect(deliveriesOf(eventIds[1]!)).toHaveLength(0);
    // The receiver was told once, signed, that the subscription ended...
    expect(received.filter((r) => (JSON.parse(r.body) as { type?: string }).type === "terminated")).toHaveLength(1);
    // ...and the company's index no longer lists it, so no fan-out finds it again.
    expect(await ownerRows("select subscription_id from event_subscriptions where org_id = $1 and user_id = $2", [admin.orgId, sam.userId])).toEqual([]);

    // The same message delivered again (at least once) still sends nothing.
    await deliver(eventIds[1]!);
    expect(deliveriesOf(eventIds[1]!)).toHaveLength(0);
  });
});
