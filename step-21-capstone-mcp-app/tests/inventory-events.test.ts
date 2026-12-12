import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EVENTS_EXTENSION } from "../src/events/catalog";
import { hasDatabase } from "./db";
import { colleague, removeCompanies, sampleCompany } from "./inventory-data";
import { callConfirmed, callTool, rpc2026 } from "./mcp";
import type { Connection } from "./oauth";

// The Events extra end to end: an inventory tool changes stock, the change
// records stock.low in the SAME transaction, the events queue fans it out to
// the company's subscriptions, and each subscriber's webhook gets it, signed.
// Everything runs for real here (tool, Neon, the local events queue and its
// consumer); only the receivers' HTTPS endpoints are stand-ins.
//
// Two companies with the same sample data and the same SKUs, each with a
// manager subscribed to stock.low: only the company whose stock fell hears
// about it.

const EVENTS_CAPS = { extensions: { [EVENTS_EXTENSION]: {} } };
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => 64 - i)))}`;
const HOOK = { north: "https://hooks.north-receiver.com/stockroom", south: "https://hooks.south-receiver.com/stockroom" };
const received: Record<keyof typeof HOOK, Record<string, unknown>[]> = { north: [], south: [] };

let north: Connection;
let south: Connection;
let northStaff: Connection;
let northManager: Connection;

async function subscribe(who: Connection, name: string, url: string) {
  const subscribed = await rpc2026<{ id: string }>(who.accessToken, "events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url, secret: SECRET }, cursor: null }, EVENTS_CAPS);
  expect(subscribed.error, JSON.stringify(subscribed.error)).toBeUndefined();
}

async function until(check: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
}

beforeAll(async () => {
  if (!hasDatabase) return;
  [north, south] = await Promise.all([sampleCompany("northwind"), sampleCompany("northwind")]);
  [northStaff, northManager] = await Promise.all([colleague(north, "staff"), colleague(north, "manager")]);
  const southManager = await colleague(south, "manager");

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const which = (Object.keys(HOOK) as (keyof typeof HOOK)[]).find((k) => url.startsWith(HOOK[k]));
    if (!which) return realFetch(input, init);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    received[which].push(body);
    return new Response(null, { status: 204 });
  });

  await subscribe(northManager, "stock.low", HOOK.north);
  await subscribe(northManager, "po.approved", HOOK.north);
  await subscribe(southManager, "stock.low", HOOK.south);
  await subscribe(southManager, "po.approved", HOOK.south);
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  if (hasDatabase) await removeCompanies([north.orgId, south.orgId]);
});

const names = (list: Record<string, unknown>[]) => list.map((b) => `${String(b.name)}:${JSON.stringify(b.data ?? {})}`);

describe.skipIf(!hasDatabase)("inventory events reach the company's own subscribers", () => {
  it("pushes stock.low from record_stock_movement to the company's webhook, and to no other company", async () => {
    const moved = await callTool(northStaff.accessToken, "record_stock_movement", { sku: "HAMMER-16OZ", qty_delta: -5, reason: "sale", idempotency_key: crypto.randomUUID() });
    expect(moved.isError).toBeFalsy();
    await until(() => received.north.some((b) => b.name === "stock.low"));
    expect(names(received.north).filter((n) => n.startsWith("stock.low"))).toEqual([expect.stringContaining('"sku":"HAMMER-16OZ"')]);
    expect(received.south).toEqual([]);
  }, 40_000);

  it("pushes po.approved once the manager confirms, with the PO number and no other company's data", async () => {
    const po = String((await callTool(northStaff.accessToken, "create_purchase_order", { supplier: "Summit Tools", lines: [{ sku: "HAMMER-16OZ", qty: 12 }] })).structuredContent?.po_number);
    await callTool(northStaff.accessToken, "submit_purchase_order", { po_number: po });
    const approved = await callConfirmed(northManager.accessToken, "approve_purchase_order", { po_number: po });
    expect(approved.isError).toBeFalsy();
    await until(() => received.north.some((b) => b.name === "po.approved"));
    expect(names(received.north).filter((n) => n.startsWith("po.approved"))).toEqual([expect.stringContaining(`"poNumber":"${po}"`)]);
    // South has a PO with the same number range, but heard nothing.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(received.south).toEqual([]);
  }, 40_000);

  it("offers the same events to clients without the extension, through list_recent_events", async () => {
    const mine = JSON.stringify((await callTool(northManager.accessToken, "list_recent_events")).structuredContent);
    expect(mine).toContain("HAMMER-16OZ");
    const theirs = (await callTool(south.accessToken, "list_recent_events")).structuredContent as { events: unknown[] };
    expect(theirs.events).toEqual([]);
  });
});
