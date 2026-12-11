import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { Meter, METER_LABELS } from "../../src/billing/plans";
import { GetMyPlanOutput } from "../../src/schemas/plan";
import { ProgressBar, Report, type StatusTone, ToolResultGate } from "../shared/components";
import { formatCount, formatDay, longMonth } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// Plan and usage (step 20): shows get_my_plan's result, the company's plan
// and one bar per monthly allowance, built from the library's Report and
// ProgressBar.
//
// It holds NO checkout and no plan logic (book lesson 20.15). Its one button
// asks the HOST to open the public plans page in the user's browser
// (app.openLink, the standard MCP Apps call), outside the chat. Upgrading is
// change_plan's job, which an admin asks for in the chat; payment happens
// only on Stripe's own page. Every number here comes from the server, which
// alone decides what a call may use.

const STATUS: Record<GetMyPlanOutput["status"], { text: string; tone: StatusTone }> = {
  active: { text: "Active", tone: "good" },
  past_due: { text: "Payment overdue", tone: "danger" },
  canceled: { text: "Canceled", tone: "neutral" },
};

export function PlanUsage() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom plan and usage", output: GetMyPlanOutput });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading your plan…">
      {(data) => <Plan app={app} data={data} />}
    </ToolResultGate>
  );
}

function Plan({ app, data }: { app: App | null; data: GetMyPlanOutput }) {
  const [problem, setProblem] = useState<string | null>(null);
  const status = STATUS[data.status];
  const price = data.priceUsdPerMonth === 0 ? "Free" : `$${data.priceUsdPerMonth}/month`;

  async function openPlans() {
    if (!app) return;
    try {
      const { isError } = await app.openLink({ url: data.plansPage });
      setProblem(isError ? `This app can't open links. The plans are at ${data.plansPage}` : null);
    } catch {
      setProblem(`This app can't open links. The plans are at ${data.plansPage}`);
    }
  }

  return (
    <Report title={`${data.planName} plan · ${price}`} status={status.text} tone={status.tone}>
      {data.status === "past_due" && <p className="sr-error">A renewal payment failed and Stripe is retrying it. A company admin can update the card on Stripe's page.</p>}
      {Meter.options.map((meter) => {
        const { used, limit, remaining } = data.usage[meter];
        const label = METER_LABELS[meter];
        if (limit === 0) {
          return <p key={meter} className="sr-muted">{capitalize(label)}: not included in the {data.planName} plan.</p>;
        }
        return (
          <div key={meter}>
            <p>{capitalize(label)}</p>
            <ProgressBar
              percent={(used / limit) * 100}
              label={`${capitalize(label)} used in ${longMonth(data.month)}`}
              caption={`${formatCount(used)} of ${formatCount(limit)} used · ${formatCount(remaining)} left`}
            />
          </div>
        );
      })}
      <p className="sr-muted">
        Counted for the whole company in {longMonth(data.month)}. Resets on {formatDay(data.resetsAt.slice(0, 10))} (UTC).
        {data.paidUntil ? ` Paid until ${formatDay(data.paidUntil.slice(0, 10))}.` : ""} Up to {formatCount(data.members)} people.
      </p>
      <button type="button" className="sr-button" onClick={() => void openPlans()} disabled={!app}>
        See the plans
      </button>
      {problem && <p className="sr-error">{problem}</p>}
    </Report>
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
