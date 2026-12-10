import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EVENTS_EXTENSION } from "../src/events/catalog";
import { consumeEvents } from "../src/events/consumer";
import { encodeCursor } from "../src/events/log";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool, rpc2026, callConfirmed } from "./mcp";
import { type Connection, connect } from "./oauth";
import { fakeMessage } from "./queue";

// Events across companies, and duplicates (step 15, prompt 6).
//
// Two shared-tier companies, Ana's and Ben's, in the same tables. Each
// subscribes a webhook to its own receiver and each creates an order. A test
// passes only if no event of one company ever reaches the other: not by
// webhook, not by events/poll, not by list_recent_events, and not through a
// queue message forged to point at the other company's event. Then the same
// delivery is made to arrive again in several ways, and the receiver must see
// each event once.

type Company = { label: string; conn: Connection; customer: string; receiver: string; orderNumber?: string; eventId?: string };
const EVENTS_CAPS = { extensions: { [EVENTS_EXTENSION]: {} } };
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => 200 - i)))}`;

const ana: Company = { label: "Ana", conn: undefined!, customer: "Anchor Bay Traders", receiver: "https://hooks.ana-receiver.com/events" };
const ben: Company = { label: "Ben", conn: undefined!, customer: "Bentley Wholesale", receiver: "https://hooks.ben-receiver.com/events" };

/** Every delivery the fake receivers were sent, by receiver URL. */
const received: { url: string; eventId: string; body: string }[] = [];
const sentTo = (c: Company) => received.filter((r) => r.url === c.receiver);

async function seed(c: Company): Promise<void> {
  const org = c.conn.orgId;
  await asOwner([
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [org] },
    { text: "insert into customers (org_id, name, email, city) values ($1, $2, 'buyer@example.test', 'Lahore')", params: [org, c.customer] },
    {
      text: "insert into products (org_id, category_id, name, catalog_price) select $1, category_id, 'Widget', 10.00 from categories where org_id = $1",
      params: [org],
    },
  ]);
  const saved = await callConfirmed(c.conn.accessToken, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 });
  expect(saved.isError, saved.content[0]?.text).toBeFalsy();
}

async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found !== undefined) return found;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Gives the queue time to run anything a test just sent, so a missing POST really is missing. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 3_000));

const envelope = (orgId: string, userId: string) => ({ orgId, userId, requestId: crypto.randomUUID() });

beforeAll(async () => {
  ana.conn = await connect();
  ben.conn = await connect();
  expect(ana.conn.orgId).not.toBe(ben.conn.orgId);

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== ana.receiver && url !== ben.receiver) return realFetch(input, init);
    const body = String(init?.body ?? "");
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
    received.push({ url, eventId: new Headers(init?.headers).get("webhook-id") ?? "", body });
    return new Response(null, { status: 204 });
  });

  if (!hasDatabase) return;
  await seed(ana);
  await seed(ben);
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (!hasDatabase) return;
  for (const c of [ana, ben]) {
    await asOwner(
      ["events", "event_subscriptions", "order_items", "orders", "products", "customers", "categories", "company_settings"].map((table) => ({
        text: `delete from ${table} where org_id = $1`,
        params: [c.conn.orgId],
      })),
    );
  }
});

describe.skipIf(!hasDatabase)("events never cross companies", () => {
  it("each company subscribes its own receiver and creates an order", async () => {
    for (const c of [ana, ben]) {
      const subscribed = await rpc2026<{ id: string }>(
        c.conn.accessToken,
        "events/subscribe",
        { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: c.receiver, secret: SECRET }, cursor: null },
        EVENTS_CAPS,
      );
      expect(subscribed.error, `${c.label} subscribe`).toBeUndefined();
    }
    for (const c of [ana, ben]) {
      const created = await callTool(c.conn.accessToken, "create_order", { customer: c.customer, items: [{ product: "Widget", quantity: 2 }] });
      expect(created.isError, created.content[0]?.text).toBeFalsy();
      c.orderNumber = (created.structuredContent as { order_number: string }).order_number;
      const [row] = await ownerRows("select event_id from events where org_id = $1 and name = 'order.created'", [c.conn.orgId]);
      c.eventId = String(row!.event_id);
    }
    expect(ana.eventId).not.toBe(ben.eventId);
  });

  for (const [self, other] of [
    [ana, ben],
    [ben, ana],
  ] as const) {
    it(`${self.label}'s receiver gets only ${self.label}'s event, never ${other.label}'s`, async () => {
      await waitFor(() => sentTo(self).find((r) => r.eventId === self.eventId), `${self.label}'s delivery`);
      await waitFor(() => sentTo(other).find((r) => r.eventId === other.eventId), `${other.label}'s delivery`);
      expect(sentTo(self).map((r) => r.eventId)).toEqual([self.eventId]);
      for (const r of sentTo(self)) {
        expect(r.body).not.toContain(other.customer);
        expect(r.body).not.toContain(other.eventId!);
      }
    });

    it(`${self.label}'s events/poll from the very start shows none of ${other.label}'s events`, async () => {
      const polled = await rpc2026<{ events: { eventId: string }[] }>(
        self.conn.accessToken,
        "events/poll",
        { name: "order.created", arguments: {}, cursor: encodeCursor(0) },
        EVENTS_CAPS,
      );
      expect(polled.result?.events.map((e) => e.eventId)).toEqual([self.eventId]);
      expect(JSON.stringify(polled.result)).not.toContain(other.customer);
    });

    it(`${self.label}'s list_recent_events shows none of ${other.label}'s events, whatever cursor it passes`, async () => {
      const recent = await callTool(self.conn.accessToken, "list_recent_events", {});
      expect(recent.isError, recent.content[0]?.text).toBeFalsy();
      const events = (recent.structuredContent as { events: { eventId: string }[] }).events;
      expect(events.map((e) => e.eventId)).toEqual([self.eventId]);
      // Cursors are positions in the caller's own company's log, so an early one still reads only its own events.
      const fromStart = await callTool(self.conn.accessToken, "list_recent_events", { after: encodeCursor(0) });
      const text = JSON.stringify(fromStart);
      expect(text).not.toContain(other.customer);
      // (Not the order number: each company numbers its own orders, so both start at SO-1001.)
      expect(text).not.toContain(other.eventId!);
    });

    it(`a delivery message pointing ${self.label}'s subscription at ${other.label}'s event sends nothing`, async () => {
      const [sub] = await ownerRows("select subscription_id from event_subscriptions where org_id = $1", [self.conn.orgId]);
      const before = received.length;
      const forged = fakeMessage({
        v: 1,
        kind: "event.deliver",
        envelope: envelope(self.conn.orgId, self.conn.userId),
        subscriptionId: sub!.subscription_id,
        eventId: other.eventId,
        name: "order.created",
      });
      await consumeEvents([forged], env.AUTH_DB);
      expect(forged.acked).toBe(true);
      expect(received.length).toBe(before);
    });

    it(`an envelope claiming ${other.label}'s company for ${self.label}'s user sends nothing`, async () => {
      const [sub] = await ownerRows("select subscription_id from event_subscriptions where org_id = $1", [self.conn.orgId]);
      const before = received.length;
      const forged = fakeMessage({
        v: 1,
        kind: "event.deliver",
        envelope: envelope(other.conn.orgId, self.conn.userId), // self isn't a member there
        subscriptionId: sub!.subscription_id,
        eventId: other.eventId,
        name: "order.created",
      });
      await consumeEvents([forged], env.AUTH_DB);
      expect(forged.acked).toBe(true);
      expect(received.length).toBe(before);
      // ...and self's real subscription, in its own company, is untouched.
      const [still] = await ownerRows("select 1 as ok from event_subscriptions where org_id = $1", [self.conn.orgId]);
      expect(still).toBeDefined();
    });

    it(`a fan-out for ${other.label}'s event under ${self.label}'s company reaches no one`, async () => {
      const before = received.length;
      const forged = fakeMessage({ v: 1, kind: "event.fanout", envelope: envelope(self.conn.orgId, self.conn.userId), eventId: other.eventId });
      await consumeEvents([forged], env.AUTH_DB);
      expect(forged.acked).toBe(true);
      await settle();
      expect(received.length).toBe(before);
    });
  }
});

describe.skipIf(!hasDatabase)("a duplicate delivery is ignored", () => {
  const deliverCopy = async () => {
    const [sub] = await ownerRows("select subscription_id from event_subscriptions where org_id = $1", [ana.conn.orgId]);
    return fakeMessage({
      v: 1,
      kind: "event.deliver",
      envelope: envelope(ana.conn.orgId, ana.conn.userId),
      subscriptionId: sub!.subscription_id,
      eventId: ana.eventId,
      name: "order.created",
    });
  };
  const countForAna = () => sentTo(ana).filter((r) => r.eventId === ana.eventId).length;

  it("the same delivery message arriving again, alone or twice in one batch, sends nothing more", async () => {
    expect(countForAna()).toBe(1);
    const again = await deliverCopy();
    await consumeEvents([again], env.AUTH_DB);
    const [one, two] = [await deliverCopy(), await deliverCopy()];
    await consumeEvents([one, two], env.AUTH_DB);
    expect([again.acked, one.acked, two.acked]).toEqual([true, true, true]);
    expect(countForAna()).toBe(1);
  });

  it("two copies of the same delivery running at once send it at most once", async () => {
    const copies = await Promise.all([deliverCopy(), deliverCopy(), deliverCopy()]);
    await Promise.all(copies.map((m) => consumeEvents([m], env.AUTH_DB)));
    expect(countForAna()).toBe(1);
  });

  it("a repeated fan-out (the producer's message delivered twice) still sends the event once", async () => {
    const fanout = () => fakeMessage({ v: 1, kind: "event.fanout", envelope: envelope(ana.conn.orgId, ana.conn.userId), eventId: ana.eventId });
    const [first, second] = [fanout(), fanout()];
    await consumeEvents([first], env.AUTH_DB);
    await consumeEvents([second], env.AUTH_DB);
    expect([first.acked, second.acked]).toEqual([true, true]);
    await settle();
    expect(countForAna()).toBe(1);
  });

  it("re-recording the same order event writes no second row", async () => {
    const rows = await ownerRows("select event_id from events where org_id = $1", [ana.conn.orgId]);
    expect(rows.map((r) => r.event_id)).toEqual([ana.eventId]);
  });
});

describe.skipIf(!hasDatabase)("list_recent_events", () => {
  it("returns the event with its suggested follow-up and a cursor that moves forward", async () => {
    const first = await callTool(ana.conn.accessToken, "list_recent_events", { name: "order.created" });
    const out = first.structuredContent as { events: { _meta: Record<string, { tool: string }> }[]; cursor: string };
    expect(out.events[0]!._meta["stockroom/followUp"]!.tool).toBe("list_orders");
    expect(first.content[0]!.text).toContain("list_orders");

    const nothingNew = await callTool(ana.conn.accessToken, "list_recent_events", { after: out.cursor });
    expect((nothingNew.structuredContent as { events: unknown[] }).events).toEqual([]);
    expect(nothingNew.content[0]!.text).toContain("Nothing new");
  });

  it("refuses a cursor it didn't make, with a way forward", async () => {
    const bad = await callTool(ana.conn.accessToken, "list_recent_events", { after: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain("without `after`");
  });

  it("is read-only", async () => {
    const tools = await rpc2026<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>(ana.conn.accessToken, "tools/list");
    expect(tools.result?.tools.find((t) => t.name === "list_recent_events")?.annotations?.readOnlyHint).toBe(true);
  });
});
