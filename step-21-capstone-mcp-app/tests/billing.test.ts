import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { companyUsage } from "../src/billing/company-usage-stub";
import { PLANS } from "../src/billing/plans";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callConfirmed, callTool, confirmationAsked } from "./mcp";
import { type Connection, connect, setTestPlan } from "./oauth";

// The plan check on every tool call (step 20, book lessons 17.9 and 20.15),
// through /mcp the way Claude or ChatGPT calls it: the company's plan decides,
// on the server, whether each call may run, and usage is counted per company
// in its CompanyUsage Durable Object.
//
// list_company_members is the call used for counting: it is metered like any look-up
// but reads only the user's own Durable Object, so these run without Neon.
// The tests that need Neon (background work, the plan read from Neon) say so.

const used = async (who: Connection) => (await companyUsage(who).report(Date.now())).used;
/** Uses up all but `left` of the company's calls this month, as earlier calls would have. */
const useAllBut = async (who: Connection, left: number) => {
  const { calls } = await used(who);
  const limit = PLANS.free.limits.calls;
  await companyUsage(who).consume({ calls: limit - calls - left }, Date.now());
};

describe("the plan check on every call", () => {
  it("lets a Free company make its 300 calls, then refuses with what failed, when it resets and the one link that fixes it", async () => {
    const who = await connect({ plan: "free" });
    await useAllBut(who, 1);

    const last = await callTool(who.accessToken, "list_company_members");
    expect(last.isError, last.content[0]?.text).toBeFalsy();

    const refused = await callTool(who.accessToken, "list_company_members");
    expect(refused.isError).toBe(true);
    const text = refused.content[0]!.text;
    expect(text).toContain("Plan limit reached");
    expect(text).toContain("all 300 tool calls in its Free plan");
    expect(text).toContain("resets on");
    expect(text).toContain("http://localhost:8787/plans");
    expect(text).toContain("change_plan");
    // A tool error the model reads, not an HTTP failure, and the refused call wasn't counted.
    expect((await used(who)).calls).toBe(PLANS.free.limits.calls);
  });

  it("still answers get_my_plan and whoami once everything is used, and never counts them", async () => {
    const who = await connect({ plan: "free" });
    await useAllBut(who, 0);

    const plan = await callTool(who.accessToken, "get_my_plan");
    expect(plan.isError, plan.content[0]?.text).toBeFalsy();
    expect(plan.structuredContent).toMatchObject({
      plan: "free",
      status: "active",
      usage: { calls: { used: 300, limit: 300, remaining: 0 }, import_rows: { limit: 0 } },
      plansPage: "http://localhost:8787/plans",
    });
    expect((await callTool(who.accessToken, "whoami")).isError).toBeFalsy();
    expect((await used(who)).calls).toBe(PLANS.free.limits.calls);
  });

  it("can't be pushed past the limit by 20 calls at once", async () => {
    const who = await connect({ plan: "free" });
    await useAllBut(who, 5);
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(who.accessToken, "list_company_members")));
    expect(results.filter((r) => !r.isError)).toHaveLength(5);
    expect(results.filter((r) => r.isError && r.content[0]!.text.startsWith("Plan limit reached"))).toHaveLength(15);
    expect((await used(who)).calls).toBe(PLANS.free.limits.calls);
  });

  it("gives back a call that failed and did nothing", async () => {
    const who = await connect({ plan: "free" });
    // A new company has no settings yet: the tool answers with an error and changes nothing.
    const failed = await callTool(who.accessToken, "get_company_settings");
    expect(failed.isError).toBe(true);
    expect(await used(who)).toMatchObject({ calls: 0 });
  });

  it("holds the company to the plan's member limit", async () => {
    const who = await connect({ plan: "free" });
    const invite = (email: string) => callTool(who.accessToken, "invite_member", { email, role: "staff" });
    // Free allows 3 people: the admin, plus two invitations.
    expect((await invite("first@example.com")).isError).toBeFalsy();
    expect((await invite("second@example.com")).isError).toBeFalsy();
    const third = await invite("third@example.com");
    expect(third.isError).toBe(true);
    expect(third.content[0]!.text).toContain("the Free plan allows 3 people");
    // Inviting someone already invited again doesn't take another place.
    expect((await invite("first@example.com")).isError).toBeFalsy();
    // And on a bigger plan the same invitation goes through.
    await setTestPlan(who.orgId, "pro", "active", 1);
    expect((await invite("third@example.com")).isError).toBeFalsy();
  });

  it("counts every member's calls against the one company, and nothing against another company", async () => {
    const a = await connect({ plan: "free" });
    const b = await connect({ plan: "free" });
    await useAllBut(a, 0);
    expect((await callTool(a.accessToken, "list_company_members")).isError).toBe(true);
    expect((await callTool(b.accessToken, "list_company_members")).isError).toBeFalsy();
    expect((await used(b)).calls).toBe(1);
  });
});

// --- with Neon ------------------------------------------------------------------

const orgs: string[] = [];
afterAll(async () => {
  if (!hasDatabase || orgs.length === 0) return;
  await asOwner(
    ["company_plans"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
  );
});

describe.skipIf(!hasDatabase)("the plan from Neon", () => {
  it("reads a new company's plan from Neon the first time (no row: Free), then only from its Durable Object", async () => {
    const who = await connect({ plan: null });
    orgs.push(who.orgId);
    const plan = await callTool(who.accessToken, "get_my_plan");
    expect(plan.isError, plan.content[0]?.text).toBeFalsy();
    expect(plan.structuredContent).toMatchObject({ plan: "free", status: "active" });

    // A row in Neon now changes nothing until the webhook pushes it: the copy is what's checked.
    await asOwner([{ text: "insert into company_plans (org_id, plan, status, applied_event_created) values ($1, 'team', 'active', 1)", params: [who.orgId] }]);
    expect((await callTool(who.accessToken, "get_my_plan")).structuredContent).toMatchObject({ plan: "free" });
  });
});
