import { z } from "zod";
import { Meter, PlanId, PlanStatus } from "../billing/plans";

// get_my_plan's result (step 20), shared by the tool (src/tools/get-my-plan.ts)
// and its widget (widgets/plan-usage), which checks every result against it.
// Kept here, away from the tool, because the widget is bundled for the
// browser and can't import the Worker's own modules.

export const MeterUsage = z.object({
  used: z.number().int().min(0),
  limit: z.number().int().min(0),
  remaining: z.number().int().min(0),
});

export const GetMyPlanOutput = z
  .object({
    plan: PlanId.describe("The plan whose limits apply now. A canceled subscription counts as free."),
    planName: z.string(),
    status: PlanStatus.describe("active, past_due (a renewal failed; Stripe is retrying) or canceled."),
    priceUsdPerMonth: z.number(),
    month: z.string().describe("The month being counted, YYYY-MM in UTC."),
    resetsAt: z.string().describe("When usage starts again from zero (ISO 8601, UTC)."),
    usage: z.record(Meter, MeterUsage).describe("This month's usage of each meter, for the whole company."),
    members: z.number().int().describe("How many people the plan allows in the company."),
    paidUntil: z.string().nullable().describe("When the current paid period ends, or null on Free."),
    plansPage: z.url().describe("The public plans page, outside the chat."),
  })
  .describe("The company's plan and this month's usage.");
export type GetMyPlanOutput = z.infer<typeof GetMyPlanOutput>;
