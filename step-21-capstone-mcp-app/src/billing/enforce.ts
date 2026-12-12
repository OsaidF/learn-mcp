import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { forBilling, readCompanyPlan } from "../db/billing";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { getTenant, type TenantContext } from "../tenant/context";
import { type ToolErrorResult, toolError } from "../tools/errors";
import type { ConsumeResult, UsageReport } from "./company-usage";
import { companyUsage } from "./company-usage-stub";
import { usageFor } from "./meters";
import { METER_LABELS, monthName, PLANS, type PlanSnapshot, plansPageUrl, resetDescription, type Usage } from "./plans";

// The plan check on every tool call (step 20, book lessons 17.9 and 20.15).
//
// After the token check (/mcp), the scope check and the per-user rate limits,
// every tool call asks the company's CompanyUsage Durable Object: does this
// company's plan allow this call this month? The object checks and counts in
// one step, so concurrent calls can't slip past the limit. A widget's calls
// come through here too: a screen is not a way around paying.
//
// The answer when the plan doesn't allow it is a TOOL ERROR, not an HTTP 403,
// so the model reads it and can give the person the one link that fixes it.
// The check never lives in a tool description, a skill or a widget, which
// anyone using them can read or change.

/** Does this result mean the tool did nothing yet (failed, or only asked to confirm)? Then its count is given back. */
function didNothing(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const r = result as { isError?: boolean; resultType?: string };
  return r.isError === true || r.resultType === "input_required";
}

/**
 * The company's plan copy, filled from Neon the first time a company is seen
 * (or after its object was reset). Throws if neither answers.
 */
export async function loadPlanSnapshot(tenant: Pick<TenantContext, "orgId" | "requestId">): Promise<void> {
  const { snapshot, version } = await forBilling(tenant, "read", readCompanyPlan);
  await companyUsage(tenant).setPlan(snapshot, version);
}

/** consume(), filling the plan copy from Neon first if the object has none. */
async function consumeWithPlan(tenant: TenantContext, usage: Usage): Promise<ConsumeResult> {
  const first = await companyUsage(tenant).consume(usage, Date.now());
  if (first.status !== "no_plan") return first;
  await loadPlanSnapshot(tenant);
  return companyUsage(tenant).consume(usage, Date.now());
}

/** The plan and this month's usage, for get_my_plan and invite_member. */
export async function planAndUsage(tenant: TenantContext): Promise<UsageReport & { snapshot: PlanSnapshot }> {
  let report = await companyUsage(tenant).report(Date.now());
  if (!report.snapshot) {
    await loadPlanSnapshot(tenant);
    report = await companyUsage(tenant).report(Date.now());
  }
  if (!report.snapshot) throw new Error("The company's plan could not be loaded.");
  return { ...report, snapshot: report.snapshot };
}

/** The message for a call the plan doesn't allow: what failed, when it resets, and the one link that fixes it. */
export function limitReached(tool: string, refused: Extract<ConsumeResult, { status: "refused" }>, now: number = Date.now()): ToolErrorResult {
  const plan = PLANS[refused.plan];
  const label = METER_LABELS[refused.meter];
  const what =
    refused.limit === 0
      ? `The ${plan.name} plan doesn't include ${label}.`
      : refused.used >= refused.limit
        ? `This company has used all ${refused.limit.toLocaleString("en-US")} ${label} in its ${plan.name} plan for ${monthName(now)}.`
        : `This call needs ${refused.requested.toLocaleString("en-US")} ${label}, but only ${(refused.limit - refused.used).toLocaleString("en-US")} ` +
          `of the ${plan.name} plan's ${refused.limit.toLocaleString("en-US")} are left for ${monthName(now)}.`;
  return toolError(
    `Plan limit reached: ${what} ${tool} did nothing. Usage resets on ${resetDescription(now)}. ` +
      "The company's owner can upgrade by asking you to change the plan (change_plan opens Stripe's payment page, outside the chat), " +
      `or see the plans at ${plansPageUrl(env.BETTER_AUTH_URL)}. Tell the user exactly this; don't retry the call until the plan changes.`,
  );
}

/**
 * Wraps registerTool (like guardToolScopes and limitReadTools) so every tool
 * call is checked against the company's plan and counted. Install it AFTER
 * limitReadTools: a burst the per-user rate limit refuses never uses up the
 * company's monthly allowance.
 */
export function enforcePlan(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's registerTool is generic per tool; arguments pass through unchanged
  (server as { registerTool: (...args: any[]) => unknown }).registerTool = (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => {
    // Fails at startup, not in use: a tool can't be registered unmetered.
    if (usageFor(name, {}) === undefined) throw new Error(`Tool ${name} has no entry in TOOL_METERS (src/billing/meters.ts). Add one before registering it.`);

    const metered = async (...args: unknown[]) => {
      // The SDK passes (args, ctx), or (ctx) for a tool without input: ctx is last.
      const input = (args.length > 1 ? args[0] : {}) as Record<string, unknown>;
      const usage = usageFor(name, input) ?? {};
      if (!Object.values(usage).some((amount) => (amount ?? 0) > 0)) return handler(...args);

      const tenant = getTenant(args[args.length - 1] as Parameters<typeof getTenant>[0]);
      let check: ConsumeResult;
      try {
        check = await consumeWithPlan(tenant, usage);
      } catch (error) {
        // Fail closed: a call is never let through unchecked.
        log.error(`${name}: the plan check failed`, { requestId: tenant.requestId, ...describeForLog(error) });
        return toolError(`${name} couldn't check this company's plan just now, so nothing was done. Try again in a moment.`);
      }
      if (check.status === "refused") {
        log.warn(`${name}: plan limit reached`, { requestId: tenant.requestId, plan: check.plan, meter: check.meter, limit: check.limit });
        return limitReached(name, check);
      }
      if (check.status !== "allowed") {
        return toolError(`${name} couldn't check this company's plan just now, so nothing was done. Try again in a moment.`);
      }

      const month = check.month;
      // Best effort: a failed release only means this call stays counted.
      const giveBack = async () => {
        try {
          await companyUsage(tenant).release(usage, month);
        } catch (error) {
          log.warn(`${name}: could not give back unused allowance`, { requestId: tenant.requestId, ...describeForLog(error) });
        }
      };
      let result: unknown;
      try {
        result = await handler(...args);
      } catch (error) {
        await giveBack();
        throw error;
      }
      if (didNothing(result)) await giveBack();
      return result;
    };
    return register(name, config as never, metered as never);
  };
}
