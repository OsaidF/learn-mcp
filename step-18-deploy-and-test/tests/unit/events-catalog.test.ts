import { describe, expect, it } from "vitest";
import {
  EVENT_TYPES,
  EventOccurrence,
  LISTED_EVENT_TYPES,
  OrderCreatedArguments,
  OrderCreatedData,
  ThresholdReachedArguments,
  ThresholdReachedData,
  eventIdFor,
  eventIdKey,
  matchesArguments,
} from "../../src/events/catalog";

const ORDER: OrderCreatedData = {
  orderNumber: "SO-1042",
  orderDate: "2026-12-09",
  customerName: "Karachi Coffee Co",
  total: 1234.57,
  currency: "PKR",
  source: "create_order",
};

const CROSSING: ThresholdReachedData = { month: "2026-12", total: 50_120.4, threshold: 50_000, currency: "PKR", orderCount: 37 };

describe("the event catalog (events/list)", () => {
  it("lists exactly the two events, each with poll and webhook delivery and JSON Schemas", () => {
    expect(LISTED_EVENT_TYPES.map((t) => t.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const type of LISTED_EVENT_TYPES) {
      expect(type.delivery).toEqual(["poll", "webhook"]);
      expect(type.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(type.payloadSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(type.description.length).toBeGreaterThan(40);
    }
  });

  it("describes order.created's filter and required payload fields in its schemas", () => {
    const listed = LISTED_EVENT_TYPES[0]!;
    expect(Object.keys(listed.inputSchema.properties as object)).toEqual(["minTotal"]);
    expect(listed.payloadSchema.required).toEqual(["orderNumber", "orderDate", "customerName", "total", "currency", "source"]);
  });
});

describe("payloads stay small and carry no IDs or contact details", () => {
  it("accepts a valid order.created and sales.threshold_reached", () => {
    expect(OrderCreatedData.parse(ORDER)).toEqual(ORDER);
    expect(ThresholdReachedData.parse(CROSSING)).toEqual(CROSSING);
  });

  it("refuses any extra field, such as an email, the order lines or a company ID", () => {
    for (const extra of [{ customerEmail: "a@b.com" }, { lines: [] }, { orgId: "org_1" }]) {
      expect(OrderCreatedData.safeParse({ ...ORDER, ...extra }).success).toBe(false);
    }
    expect(ThresholdReachedData.safeParse({ ...CROSSING, orgId: "org_1" }).success).toBe(false);
  });

  it("refuses an over-long customer name and a malformed month", () => {
    expect(OrderCreatedData.safeParse({ ...ORDER, customerName: "x".repeat(101) }).success).toBe(false);
    expect(ThresholdReachedData.safeParse({ ...CROSSING, month: "2026-13" }).success).toBe(false);
  });

  it("refuses unknown subscription arguments, so a client can't ask for another company", () => {
    expect(OrderCreatedArguments.safeParse({ orgId: "org_2" }).success).toBe(false);
    expect(ThresholdReachedArguments.safeParse({ threshold: 1 }).success).toBe(false);
    expect(OrderCreatedArguments.parse({})).toEqual({});
  });
});

describe("event IDs", () => {
  it("are stable for the same happening, so a duplicate can be recognised", async () => {
    const first = await eventIdFor("org_a", "order.created", ...eventIdKey("order.created", ORDER));
    const again = await eventIdFor("org_a", "order.created", ...eventIdKey("order.created", { ...ORDER, total: 1 }));
    expect(first).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(again).toBe(first);
  });

  it("differ between companies, events and parts, and never contain the company ID", async () => {
    const ids = await Promise.all([
      eventIdFor("org_a", "order.created", "SO-1042"),
      eventIdFor("org_b", "order.created", "SO-1042"),
      eventIdFor("org_a", "sales.threshold_reached", "SO-1042"),
      eventIdFor("org_a|SO", "order.created", "1042"),
    ]);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).not.toContain("org_");
  });

  it("make a raised monthly target a new threshold event", async () => {
    const at50k = await eventIdFor("org_a", "sales.threshold_reached", ...eventIdKey("sales.threshold_reached", CROSSING));
    const at60k = await eventIdFor(
      "org_a",
      "sales.threshold_reached",
      ...eventIdKey("sales.threshold_reached", { ...CROSSING, threshold: 60_000 }),
    );
    expect(at60k).not.toBe(at50k);
  });

  it("fit the occurrence shape the spec delivers", async () => {
    const occurrence = {
      eventId: await eventIdFor("org_a", "order.created", "SO-1042"),
      name: "order.created",
      timestamp: "2026-12-09T10:00:00Z",
      data: ORDER,
      cursor: null,
    };
    expect(EventOccurrence.parse(occurrence)).toEqual(occurrence);
  });
});

describe("subscription arguments", () => {
  it("filter order.created by minTotal, and let every threshold event through", () => {
    expect(matchesArguments("order.created", {}, ORDER)).toBe(true);
    expect(matchesArguments("order.created", { minTotal: 1000 }, ORDER)).toBe(true);
    expect(matchesArguments("order.created", { minTotal: 5000 }, ORDER)).toBe(false);
    expect(matchesArguments("sales.threshold_reached", {}, CROSSING)).toBe(true);
    expect(Object.keys(EVENT_TYPES)).toHaveLength(2);
  });
});
