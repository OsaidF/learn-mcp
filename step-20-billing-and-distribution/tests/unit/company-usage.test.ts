import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { companyUsage } from "../../src/billing/company-usage-stub";
import { PLANS, type PlanSnapshot } from "../../src/billing/plans";

// CompanyUsage (step 20): one Durable Object per company, holding its plan
// copy and this month's usage. The plan check on every tool call asks it.
// No Postgres needed: these always run.

/** A fresh company ID per test, so no test sees another's (or an earlier run's) counts. */
const freshOrg = () => ({ orgId: `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}` });
const snap = (plan: PlanSnapshot["plan"], status: PlanSnapshot["status"] = "active"): PlanSnapshot => ({ plan, status, currentPeriodEnd: null });

// A fixed moment in the middle of a month, so a test never straddles midnight on the 1st.
const NOW = Date.UTC(2026, 11, 15, 12);

describe("CompanyUsage", () => {
  it("is named org:<orgId>, from the company alone", () => {
    const company = freshOrg();
    expect(companyUsage(company).id.equals(env.COMPANY_USAGE.idFromName(`org:${company.orgId}`))).toBe(true);
  });

  it("asks for the plan before counting anything, when it has no copy yet", async () => {
    const company = freshOrg();
    expect(await companyUsage(company).consume({ calls: 1 }, NOW)).toEqual({ status: "no_plan" });
    expect((await companyUsage(company).report(NOW)).used.calls).toBe(0);
  });

  it("counts calls up to the plan's limit, then refuses without counting the refused call", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    const limit = PLANS.free.limits.calls;
    expect(await companyUsage(company).consume({ calls: limit - 1 }, NOW)).toMatchObject({ status: "allowed", remaining: { calls: 1 } });
    expect(await companyUsage(company).consume({ calls: 1 }, NOW)).toMatchObject({ status: "allowed", remaining: { calls: 0 } });
    expect(await companyUsage(company).consume({ calls: 1 }, NOW)).toEqual({ status: "refused", plan: "free", meter: "calls", limit, used: limit, requested: 1 });
    expect((await companyUsage(company).report(NOW)).used.calls).toBe(limit);
  });

  it("refuses the whole call if ANY meter would go over, and counts none of them", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    await companyUsage(company).consume({ searches: PLANS.free.limits.searches }, NOW);
    expect(await companyUsage(company).consume({ calls: 1, searches: 1 }, NOW)).toMatchObject({ status: "refused", meter: "searches" });
    expect((await companyUsage(company).report(NOW)).used.calls).toBe(0);
  });

  it("refuses a meter the plan doesn't include at all", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    expect(await companyUsage(company).consume({ calls: 1, import_rows: 5 }, NOW)).toMatchObject({ status: "refused", meter: "import_rows", limit: 0 });
  });

  it("can't be pushed past the limit by 20 calls at once: exactly the 5 that fit get through", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    const limit = PLANS.free.limits.calls;
    await companyUsage(company).consume({ calls: limit - 5 }, NOW);
    const results = await Promise.all(Array.from({ length: 20 }, () => companyUsage(company).consume({ calls: 1 }, NOW)));
    expect(results.filter((r) => r.status === "allowed")).toHaveLength(5);
    expect(results.filter((r) => r.status === "refused")).toHaveLength(15);
    expect((await companyUsage(company).report(NOW)).used.calls).toBe(limit);
  });

  it("starts each calendar month (UTC) from zero", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    await companyUsage(company).consume({ calls: PLANS.free.limits.calls }, NOW);
    expect((await companyUsage(company).consume({ calls: 1 }, NOW)).status).toBe("refused");
    const nextMonth = Date.UTC(2027, 0, 1, 0, 0, 0);
    expect((await companyUsage(company).consume({ calls: 1 }, nextMonth)).status).toBe("allowed");
    expect(await companyUsage(company).report(nextMonth)).toMatchObject({ month: "2027-01", used: { calls: 1 } });
  });

  it("applies an upgrade at once and keeps this month's usage", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    await companyUsage(company).consume({ calls: PLANS.free.limits.calls }, NOW);
    await companyUsage(company).setPlan(snap("pro"), 100);
    expect(await companyUsage(company).consume({ calls: 1 }, NOW)).toMatchObject({
      status: "allowed",
      plan: "pro",
      remaining: { calls: PLANS.pro.limits.calls - PLANS.free.limits.calls - 1 },
    });
  });

  it("ignores a plan from an older Stripe event, and applies one from the same event again", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("team"), 200);
    expect(await companyUsage(company).setPlan(snap("pro"), 100)).toEqual({ applied: false });
    expect((await companyUsage(company).report(NOW)).snapshot?.plan).toBe("team");
    expect(await companyUsage(company).setPlan(snap("team"), 200)).toEqual({ applied: true });
  });

  it("holds a canceled company to Free's limits", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("pro"), 100);
    await companyUsage(company).setPlan(snap("pro", "canceled"), 200);
    expect(await companyUsage(company).consume({ calls: 1, reports: 2 }, NOW)).toMatchObject({ status: "refused", plan: "free", meter: "reports", limit: 1 });
  });

  it("tells background work started before a downgrade to stop, and work started after it to go on", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("team"), 100, NOW - 60_000);
    const startedBefore = NOW - 1_000;
    expect(await companyUsage(company).planEndedSince(startedBefore)).toBe(false);
    await companyUsage(company).setPlan(snap("team", "canceled"), 200, NOW);
    expect(await companyUsage(company).planEndedSince(startedBefore)).toBe(true);
    expect(await companyUsage(company).planEndedSince(NOW + 1_000)).toBe(false);
    // An upgrade is not a reason to stop anything.
    const other = freshOrg();
    await companyUsage(other).setPlan(snap("free"), 0, NOW - 60_000);
    await companyUsage(other).setPlan(snap("pro"), 100, NOW);
    expect(await companyUsage(other).planEndedSince(startedBefore)).toBe(false);
  });

  it("gives back a call that did nothing, never below zero", async () => {
    const company = freshOrg();
    await companyUsage(company).setPlan(snap("free"), 0);
    await companyUsage(company).consume({ calls: 3, reports: 1 }, NOW);
    await companyUsage(company).release({ calls: 1, reports: 1 }, "2026-12");
    expect((await companyUsage(company).report(NOW)).used).toMatchObject({ calls: 2, reports: 0 });
    await companyUsage(company).release({ calls: 50 }, "2026-12");
    expect((await companyUsage(company).report(NOW)).used.calls).toBe(0);
  });

  it("keeps each company's usage apart: A using everything leaves B at zero", async () => {
    const a = freshOrg();
    const b = freshOrg();
    await companyUsage(a).setPlan(snap("free"), 0);
    await companyUsage(b).setPlan(snap("free"), 0);
    await companyUsage(a).consume({ calls: PLANS.free.limits.calls }, NOW);
    expect((await companyUsage(a).consume({ calls: 1 }, NOW)).status).toBe("refused");
    expect((await companyUsage(b).report(NOW)).used.calls).toBe(0);
    expect((await companyUsage(b).consume({ calls: 1 }, NOW)).status).toBe("allowed");
  });
});
