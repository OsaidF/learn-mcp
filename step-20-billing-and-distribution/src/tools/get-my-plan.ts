import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { planAndUsage } from "../billing/enforce";
import { effectivePlan, Meter, METER_LABELS, PLANS, plansPageUrl, resetDescription, monthResetsAt } from "../billing/plans";
import { GetMyPlanOutput } from "../schemas/plan";
import { WIDGETS } from "../widgets/resources";
import { getTenant } from "../tenant/context";
import { withStorageErrors } from "./errors";

/**
 * get_my_plan: the company's plan and how much of this month's allowance is
 * left. Always free (TOOL_METERS), so a company that has used everything can
 * still see why and what to do. Read-only and free of payment: upgrading goes
 * through change_plan, which opens Stripe's own page outside the chat.
 */
export function registerGetMyPlan(server: McpServer): void {
  server.registerTool(
    "get_my_plan",
    {
      title: "Show the company's plan and usage",
      description:
        "Show which plan this company is on (Free, Pro or Team), how much of this month's allowance it has used (tool calls, searches, " +
        "sales reports, imported order rows), when usage resets, and the link to the plans page. Use it when the user asks about their " +
        "plan, limits, usage or billing, or after a call was refused because a plan limit was reached. It never charges anything and " +
        "doesn't count against the plan. To upgrade, an admin uses change_plan.",
      inputSchema: z.object({}),
      outputSchema: GetMyPlanOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // The plan and usage widget (widgets/plan-usage): bars per allowance and a link to the plans page. No checkout.
      _meta: { ui: { resourceUri: WIDGETS.planUsage.uri } },
    },
    async (_args, ctx) =>
      withStorageErrors("get_my_plan", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const now = Date.now();
        const report = await planAndUsage(tenant);
        const plan = effectivePlan(report.snapshot);
        const definition = PLANS[plan];
        const usage = Object.fromEntries(
          Meter.options.map((meter) => {
            const limit = definition.limits[meter];
            const used = report.used[meter];
            return [meter, { used, limit, remaining: Math.max(0, limit - used) }];
          }),
        ) as GetMyPlanOutput["usage"];
        const output: GetMyPlanOutput = {
          plan,
          planName: definition.name,
          status: report.snapshot.status,
          priceUsdPerMonth: definition.priceUsd,
          month: report.month,
          resetsAt: monthResetsAt(now).toISOString(),
          usage,
          members: definition.members,
          paidUntil: report.snapshot.currentPeriodEnd,
          plansPage: plansPageUrl(env.BETTER_AUTH_URL),
        };
        const lines = Meter.options.map((m) => `${usage[m].used.toLocaleString("en-US")} of ${usage[m].limit.toLocaleString("en-US")} ${METER_LABELS[m]}`);
        const statusNote = report.snapshot.status === "past_due" ? " A renewal payment failed and Stripe is retrying it." : "";
        return {
          content: [
            {
              type: "text" as const,
              text:
                `This company is on the ${definition.name} plan.${statusNote} Used this month: ${lines.join("; ")}. ` +
                `Usage resets on ${resetDescription(now)}. Plans: ${output.plansPage}`,
            },
          ],
          structuredContent: output,
        };
      }),
  );
}
