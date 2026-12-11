import type { ServerContext } from "@modelcontextprotocol/server";
import type { ToolName } from "../auth/scopes";
import { confirmBeforeActing, type Gate } from "../confirm/confirmation";
import type { TenantContext } from "../tenant/context";
import { planAndUsage } from "./enforce";
import { effectivePlan, type Meter, METER_LABELS, monthName, PLANS, type Usage } from "./plans";

/** An action using at least this share of any monthly allowance asks the user first. */
export const LARGE_SHARE = 0.1;

/**
 * "This uses 1 of the 10 sales reports in the Pro plan for December 2026 (9
 * left after it)." for the meters a call uses a large share of, or null if
 * it uses only a little of each. By the time a tool runs, enforcePlan has
 * already counted this call, so "used" includes it.
 */
export async function largeShareSummary(tenant: TenantContext, usage: Usage, now: number = Date.now()): Promise<string | null> {
  const { snapshot, used } = await planAndUsage(tenant);
  const plan = PLANS[effectivePlan(snapshot)];
  const parts: string[] = [];
  for (const [meter, amount] of Object.entries(usage) as [Meter, number | undefined][]) {
    if (!amount || meter === "calls") continue;
    const limit = plan.limits[meter];
    if (limit === 0 || amount / limit < LARGE_SHARE) continue;
    const left = Math.max(0, limit - used[meter]);
    parts.push(
      `${amount.toLocaleString("en-US")} of the ${limit.toLocaleString("en-US")} ${METER_LABELS[meter]} in the ${plan.name} plan ` +
        `for ${monthName(now)} (${left.toLocaleString("en-US")} left after it)`,
    );
  }
  return parts.length > 0 ? `This uses ${parts.join(", and ")}.` : null;
}

/**
 * Before an action that uses a large share of the plan (a sales report on
 * Free or Pro), ask the user, through the step 16 confirmation (a form, or the
 * two-call fallback), stating how much of the month's allowance it uses.
 * Null: go ahead (a small share, or the user confirmed this exact call).
 */
export async function confirmLargeShare(ctx: ServerContext, tenant: TenantContext, tool: ToolName, args: Record<string, unknown>, usage: Usage): Promise<Gate> {
  const summary = await largeShareSummary(tenant, usage);
  if (!summary) return null;
  return confirmBeforeActing(ctx, { tool, args, summary, word: "REPORT" });
}
