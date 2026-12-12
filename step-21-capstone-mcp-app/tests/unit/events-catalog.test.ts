import { describe, expect, it } from "vitest";
import {
  DeliveryReceivedData,
  EVENT_TYPES,
  EventOccurrence,
  LISTED_EVENT_TYPES,
  PoApprovedData,
  StockLowArguments,
  StockLowData,
  eventIdFor,
  eventIdKey,
  followUpFor,
  matchesArguments,
} from "../../src/events/catalog";

// The inventory events (NOTES.md, Extras: Events): their shapes, IDs,
// filters and suggested follow-ups. No database or queue needed.

const LOW: StockLowData = { sku: "TEA-500", productName: "Green tea 500 g", onHand: 4, reorderPoint: 10, day: "2026-12-11" };
const APPROVED: PoApprovedData = { poNumber: "PO-1042", supplierName: "FreshCo", total: 1234.5, currency: "PKR" };
const RECEIVED: DeliveryReceivedData = { poNumber: "PO-1042", supplierName: "FreshCo", receiptKey: "rcpt-1", complete: false };

describe("the event catalog (events/list)", () => {
  it("lists exactly the three inventory events, each with poll and webhook delivery and JSON Schemas", () => {
    expect(LISTED_EVENT_TYPES.map((t) => t.name)).toEqual(["stock.low", "po.approved", "delivery.received"]);
    for (const type of LISTED_EVENT_TYPES) {
      expect(type.delivery).toEqual(["poll", "webhook"]);
      expect(type.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(type.payloadSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(type.description.length).toBeGreaterThan(40);
    }
  });

  it("accepts well-formed payloads and refuses extra or malformed fields", () => {
    expect(EVENT_TYPES["stock.low"].data.safeParse(LOW).success).toBe(true);
    expect(EVENT_TYPES["po.approved"].data.safeParse(APPROVED).success).toBe(true);
    expect(EVENT_TYPES["delivery.received"].data.safeParse(RECEIVED).success).toBe(true);
    // No company or user IDs may ride along in a payload.
    expect(EVENT_TYPES["po.approved"].data.safeParse({ ...APPROVED, orgId: "x" }).success).toBe(false);
    expect(EVENT_TYPES["po.approved"].data.safeParse({ ...APPROVED, poNumber: "PO 1042; drop" }).success).toBe(false);
    expect(EVENT_TYPES["stock.low"].data.safeParse({ ...LOW, sku: "<b>x</b>" }).success).toBe(false);
  });
});

describe("event IDs", () => {
  it("are stable for one happening and differ between companies and happenings", async () => {
    const a = await eventIdFor("org1", "stock.low", ...eventIdKey("stock.low", LOW));
    expect(a).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(await eventIdFor("org1", "stock.low", ...eventIdKey("stock.low", LOW))).toBe(a);
    expect(await eventIdFor("org2", "stock.low", ...eventIdKey("stock.low", LOW))).not.toBe(a);
    // A new day is a new stock.low for the same product.
    expect(await eventIdFor("org1", "stock.low", ...eventIdKey("stock.low", { ...LOW, day: "2026-12-12" }))).not.toBe(a);
    // Each receipt against the same PO is its own delivery.received.
    const r1 = await eventIdFor("org1", "delivery.received", ...eventIdKey("delivery.received", RECEIVED));
    const r2 = await eventIdFor("org1", "delivery.received", ...eventIdKey("delivery.received", { ...RECEIVED, receiptKey: "rcpt-2" }));
    expect(r1).not.toBe(r2);
  });
});

describe("subscription filters", () => {
  it("lets stock.low be narrowed to one SKU, case-insensitively", () => {
    expect(matchesArguments("stock.low", StockLowArguments.parse({}), LOW)).toBe(true);
    expect(matchesArguments("stock.low", StockLowArguments.parse({ sku: "tea-500" }), LOW)).toBe(true);
    expect(matchesArguments("stock.low", StockLowArguments.parse({ sku: "COFFEE-1" }), LOW)).toBe(false);
    expect(StockLowArguments.safeParse({ minTotal: 5 }).success).toBe(false);
  });
});

describe("suggested follow-ups", () => {
  it("point at read-only tools, built only from pattern-checked fields", () => {
    expect(followUpFor("stock.low", LOW)).toMatchObject({ tool: "list_stock", arguments: { low_only: true }, askFirst: false });
    expect(followUpFor("po.approved", APPROVED)).toMatchObject({ tool: "get_purchase_order", arguments: { po_number: "PO-1042" }, askFirst: false });
    expect(followUpFor("delivery.received", RECEIVED)).toMatchObject({ tool: "get_purchase_order", arguments: { po_number: "PO-1042" } });
  });

  it("travel beside the data in an occurrence", () => {
    const occurrence = EventOccurrence.parse({
      eventId: `evt_${"a".repeat(32)}`,
      name: "po.approved",
      timestamp: "2026-12-11T10:00:00.000Z",
      data: APPROVED,
      _meta: { "stockroom/followUp": followUpFor("po.approved", APPROVED) },
    });
    expect(occurrence.data).toEqual(APPROVED);
  });
});
