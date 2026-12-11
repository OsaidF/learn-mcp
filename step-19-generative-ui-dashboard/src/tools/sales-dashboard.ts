import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildDashboard, DASHBOARD_LARGE_ORDERS, DASHBOARD_TOP } from "../db/dashboard";
import { forTenant } from "../db/tenant";
import { CompareTo, type DashboardOutput, type DashboardPanel, DashboardOutput as Output, PanelKind } from "../schemas/dashboard";
import { getTenant } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { toolError, withStorageErrors } from "./errors";
import { checkPeriod, describePeriod, EndDate, StartDate } from "./period";
import { markdownTable } from "./table";

// show_sales_dashboard (step 19, DASHBOARD.md): one call, one screen, for the
// broad questions ("how did we do?", a review, a forecast, "are we on track?").
// The model picks panels from a fixed list and a period; the server fills
// every number from the caller's own company in one read transaction, and the
// dashboard widget lays the panels out with the shared widget library. The
// model never writes the screen (book lesson 20.10, approved parts).

const PANEL_HELP =
  "kpis (revenue, orders, units and average order, each with its change against compare_to); " +
  "trend (revenue by month: the period's months, or the 6 months ending with it when the period is shorter; at most 24); " +
  "forecast (the last complete months and the next 3 on a straight-line trend: a projection, say so); " +
  `top_products and top_customers (top ${DASHBOARD_TOP} by revenue, the rest added up); ` +
  `large_orders (orders at or above the company's large-sale threshold, up to ${DASHBOARD_LARGE_ORDERS}); ` +
  "target_progress (revenue so far in the month of end_date, or this month, against the monthly sales target, and where the current pace ends the month).";

export function registerSalesDashboard(server: McpServer): void {
  registerAppTool(
    server,
    "show_sales_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Shows several views of the user's company's sales as ONE screen: in apps with widgets, a dashboard of KPI cards, " +
        "charts and tables; otherwise the same numbers as text. Pick this for broad questions that need more than one view " +
        "or a comparison: 'how did we do last quarter?' (kpis, trend), 'show me the sales forecast' (trend, forecast, kpis), " +
        "'are we on track for this month's target?' (target_progress, kpis), an overview of a period, or a monthly sales " +
        "review (kpis, trend, top_products, top_customers, large_orders). Choose 1 to 5 panels, most important first: " +
        `${PANEL_HELP} ` +
        "For ONE ranking or trend use get_sales_summary (a switchable chart); for the orders themselves list_orders; for " +
        "cities, categories, slow sellers or lapsed customers answer_business_question. Dates are YYYY-MM-DD, both inclusive: " +
        "give both for a comparison (leave both out for all time, which has nothing to compare with). " +
        "In apps with widgets, the dashboard already shows every number: say what stands out, don't list them again.",
      inputSchema: z.object({
        panels: z
          .array(PanelKind)
          .min(1)
          .max(5)
          .refine((list) => new Set(list).size === list.length, "Each panel at most once.")
          .describe("Which panels, in the order to show them. 1 to 5, each at most once."),
        start_date: StartDate,
        end_date: EndDate,
        compare_to: CompareTo.default("previous_period").describe(
          "What the kpis panel compares with: 'previous_period' (just before: for whole calendar months, the same number of " +
            "whole months, so a month compares with the month before and a quarter with the quarter before), 'previous_year' " +
            "(the same dates a year earlier) or 'none'. Needs both dates.",
        ),
      }),
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async ({ panels, start_date, end_date, compare_to }, ctx) => {
      const periodError = checkPeriod(start_date, end_date);
      if (periodError) return periodError;
      if (panels.includes("kpis") && compare_to !== "none" && Boolean(start_date) !== Boolean(end_date)) {
        return toolError("A comparison needs both start_date and end_date. Give both, or set compare_to to 'none'.");
      }

      return withStorageErrors("show_sales_dashboard", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const today = new Date().toISOString().slice(0, 10);
        const dashboard = await forTenant(tenant, "read", (tx) =>
          buildDashboard(tx, { panels, startDate: start_date, endDate: end_date, compareTo: compare_to, today }),
        );
        return {
          content: [{ type: "text" as const, text: dashboardText(dashboard, start_date, end_date) }],
          structuredContent: dashboard,
        };
      });
    },
  );
}

/** The same numbers as text, for clients without widgets (and for the model). */
function dashboardText(d: DashboardOutput, startDate?: string, endDate?: string): string {
  const money = (n: number | null) => (n === null ? "n/a" : `${n.toFixed(2)}${d.currency ? ` ${d.currency}` : ""}`);
  const against = d.comparison ? ` compared with ${d.comparison.startDate} to ${d.comparison.endDate}` : "";
  const parts = [`Sales dashboard ${describePeriod(startDate, endDate)}${against}.`];
  for (const panel of d.panels) parts.push(panelText(panel, money));
  return parts.join("\n\n");
}

function panelText(p: DashboardPanel, money: (n: number | null) => string): string {
  const pct = (c: number | null) => (c === null ? "" : ` (${c >= 0 ? "+" : ""}${(c * 100).toFixed(1)}%)`);
  switch (p.kind) {
    case "kpis":
      return (
        "KPIs: " +
        p.items
          .map((i) => `${i.key.replace("_", " ")} ${i.key === "revenue" || i.key === "average_order" ? money(i.value) : (i.value ?? "n/a")}${pct(i.change)}`)
          .join(", ")
      );
    case "trend":
      return p.points.length === 0 ? "Trend: no sales in the period." : `Revenue by month:\n${markdownTable(["month", "orders", "revenue"], p.points)}`;
    case "forecast":
      return p.unavailable
        ? `Forecast: ${p.unavailable}`
        : `Forecast (a projection, not a promise). ${p.method}\n${markdownTable(["month", "revenue"], p.projection)}`;
    case "top_products":
    case "top_customers": {
      const what = p.kind === "top_products" ? "products" : "customers";
      const rest = p.not_shown.groups > 0 ? `\nNot shown: ${p.not_shown.groups} more ${what}, ${money(p.not_shown.revenue)} together.` : "";
      return p.rows.length === 0 ? `Top ${what}: none in the period.` : `Top ${what}:\n${markdownTable(["name", "orders", "units", "revenue"], p.rows)}${rest}`;
    }
    case "large_orders":
      return p.unavailable
        ? `Large orders: ${p.unavailable}`
        : p.orders.length === 0
          ? `Large orders: none at or above ${money(p.threshold)}.`
          : `Large orders (at or above ${money(p.threshold)}): ${p.matching} in all, newest first:\n${markdownTable(["order_number", "order_date", "customer", "total"], p.orders)}`;
    case "target_progress": {
      const pace = p.projected_month_end !== null ? `; at this pace the month ends near ${money(p.projected_month_end)}` : "";
      const target = p.target !== null ? ` of the ${money(p.target)} target (${((p.revenue / p.target) * 100).toFixed(0)}%)` : ` (${p.unavailable})`;
      return `Target ${p.month}: ${money(p.revenue)} from ${p.orders} orders in ${p.days_elapsed} of ${p.days_in_month} days${target}${pace}.`;
    }
  }
}
