import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callConfirmed, callTool } from "../mcp";
import { type Connection, connect, connectTo } from "../oauth";

// TWO USERS, ONE COMPANY (step 17). The cross-tenant suite (tests/tenancy/)
// proves companies stay apart. This proves PEOPLE in the same company stay
// apart where the data is theirs alone: each user's draft order lives in
// their own Durable Object (org:<orgId>:user:<userId>), so a colleague can
// neither see it, change it, clear it nor submit it. Company data (orders,
// settings) is shared on purpose and is not tested here.
//
// Needs no Neon: drafts live in the Durable Object until submitted.

let ayesha: Connection; // the admin who created the company
let bilal: Connection; // a member of the same company

beforeAll(async () => {
  ayesha = await connect();
  const newcomer = await connect();
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), ayesha.orgId, newcomer.userId, Date.now())
    .run();
  bilal = await connectTo(newcomer, ayesha.orgId);
  expect(bilal.orgId).toBe(ayesha.orgId);
});

type Draft = { customer: string | null; lines: { product: string; quantity: number }[] };
const draftOf = async (who: Connection) => (await callTool(who.accessToken, "view_draft")).structuredContent as unknown as Draft;

describe("each user's draft is their own", () => {
  it("a colleague doesn't see my draft", async () => {
    const added = await callTool(ayesha.accessToken, "add_to_draft", {
      customer: "Harbor Lane Café",
      items: [{ product: "Espresso Beans 1kg", quantity: 10 }],
    });
    expect(added.isError, added.content[0]?.text).toBeFalsy();

    const theirs = await draftOf(bilal);
    expect(theirs.customer).toBeNull();
    expect(theirs.lines).toEqual([]);
    expect(JSON.stringify(theirs)).not.toContain("Harbor Lane");
  });

  it("a colleague's changes go to their own draft, not mine", async () => {
    await callTool(bilal.accessToken, "add_to_draft", { customer: "Northwind Deli", items: [{ product: "Paper Filters", quantity: 3 }] });

    const mine = await draftOf(ayesha);
    expect(mine.customer).toBe("Harbor Lane Café");
    expect(mine.lines).toEqual([{ product: "Espresso Beans 1kg", quantity: 10 }]);
    expect((await draftOf(bilal)).customer).toBe("Northwind Deli");
  });

  it("a colleague clearing their draft leaves mine alone", async () => {
    const cleared = await callConfirmed(bilal.accessToken, "clear_draft");
    expect(cleared.isError, cleared.content[0]?.text).toBeFalsy();

    expect((await draftOf(bilal)).lines).toEqual([]);
    expect((await draftOf(ayesha)).lines).toEqual([{ product: "Espresso Beans 1kg", quantity: 10 }]);
  });

  it("a colleague can't submit my draft: their submit_draft only sees their own (empty) one", async () => {
    const submitted = await callTool(bilal.accessToken, "submit_draft");
    expect(submitted.isError).toBe(true);
    expect(JSON.stringify(submitted)).not.toContain("Harbor Lane");
    expect((await draftOf(ayesha)).lines).toHaveLength(1);
  });
});
