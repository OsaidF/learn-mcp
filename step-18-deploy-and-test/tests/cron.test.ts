import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { type Connection, connect } from "./oauth";

// THE DAILY CLEAN-UP (step 15's cron, "17 3 * * *" in wrangler.jsonc), tested
// through the Worker's own scheduled() handler, exactly as Cloudflare calls it.
// No user is behind a cron run, so this is the one entry point that no MCP
// test reaches. It must:
// - delete events older than 30 days, but always keep a company's newest one
//   (event numbering continues from it, so a client's cursor never goes back);
// - delete webhook subscriptions that lapsed, and keep live ones;
// - do it company by company, so one company's clean-up never touches another's rows.

const DAY = 24 * 60 * 60 * 1000;
const eventId = () => `evt_${crypto.randomUUID().replaceAll("-", "")}`;
const subscriptionId = () => `sub_${crypto.randomUUID().replaceAll("-", "")}`;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

let ash: Connection; // three events (two old), one lapsed and one live subscription
let birch: Connection; // one old event only: its newest, so it must stay

async function seedEvent(orgId: string, seq: number, daysAgo: number) {
  await asOwner([
    {
      text: "insert into events (org_id, seq, event_id, name, occurred_at, data) values ($1, $2, $3, 'order.created', $4, '{}'::jsonb)",
      params: [orgId, seq, eventId(), ago(daysAgo)],
    },
  ]);
}

async function seedSubscription(orgId: string, userId: string, expiresInDays: number) {
  await asOwner([
    {
      text: "insert into event_subscriptions (org_id, subscription_id, user_id, name, expires_at) values ($1, $2, $3, 'order.created', $4)",
      params: [orgId, subscriptionId(), userId, ago(-expiresInDays)],
    },
  ]);
}

const seqs = async (orgId: string) =>
  (await ownerRows("select seq from events where org_id = $1 order by seq", [orgId])).map((row) => Number(row.seq));
const subscriptionsLeft = async (orgId: string) =>
  (await ownerRows("select expires_at from event_subscriptions where org_id = $1", [orgId])).length;

describe.skipIf(!hasDatabase)("the daily clean-up (scheduled)", () => {
  beforeAll(async () => {
    [ash, birch] = await Promise.all([connect(), connect()]);
    await seedEvent(ash.orgId, 1, 40);
    await seedEvent(ash.orgId, 2, 31);
    await seedEvent(ash.orgId, 3, 1);
    await seedSubscription(ash.orgId, ash.userId, -1); // lapsed yesterday
    await seedSubscription(ash.orgId, ash.userId, 5); // live for five more days
    await seedEvent(birch.orgId, 1, 45);

    // Run it the way Cloudflare does: the Worker's scheduled() with a cron controller.
    await worker.scheduled(createScheduledController({ cron: "17 3 * * *", scheduledTime: Date.now() }), env);
  });

  afterAll(async () => {
    await asOwner(
      ["events", "event_subscriptions"].map((table) => ({
        text: `delete from ${table} where org_id = any($1::text[])`,
        params: [[ash.orgId, birch.orgId]],
      })),
    );
  });

  it("deletes events older than 30 days", async () => {
    expect(await seqs(ash.orgId)).toEqual([3]);
  });

  it("keeps a company's newest event even when it is old, so numbering never restarts", async () => {
    expect(await seqs(birch.orgId)).toEqual([1]);
  });

  it("deletes lapsed webhook subscriptions and keeps live ones", async () => {
    expect(await subscriptionsLeft(ash.orgId)).toBe(1);
  });

  it("is safe to run twice: a second run changes nothing", async () => {
    await worker.scheduled(createScheduledController({ cron: "17 3 * * *" }), env);
    expect(await seqs(ash.orgId)).toEqual([3]);
    expect(await seqs(birch.orgId)).toEqual([1]);
    expect(await subscriptionsLeft(ash.orgId)).toBe(1);
  });

  it("matches the schedule in wrangler.jsonc", async () => {
    // The test above uses this cron; if the schedule changes, update both.
    const { default: config } = await import("../wrangler.jsonc?raw");
    expect(config).toContain('"crons": ["17 3 * * *"]');
  });
});
