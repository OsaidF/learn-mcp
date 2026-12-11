import { z } from "zod";
import { OrderSummary } from "./orders";

// The shapes show_sales_dashboard takes and returns (step 19, DASHBOARD.md),
// in a file that imports nothing but zod, so the server
// (src/tools/sales-dashboard.ts) and the dashboard widget (widgets/dashboard)
// share one definition.
//
// The model composes a dashboard from these approved panels; it never writes
// the screen itself. Every number in a panel comes from the company's own
// rows, read in one transaction.

export const PanelKind = z.enum(["kpis", "trend", "forecast", "top_products", "top_customers", "large_orders", "target_progress"]);
export type PanelKind = z.infer<typeof PanelKind>;

export const CompareTo = z.enum(["previous_period", "previous_year", "none"]);
export type CompareTo = z.infer<typeof CompareTo>;

const Period = z.object({
  startDate: z.string().nullable().describe("First day included (YYYY-MM-DD), or null for the first order."),
  endDate: z.string().nullable().describe("Last day included (YYYY-MM-DD), or null for the latest order."),
});

/** Why a panel has nothing to show, in a sentence for the user. */
const Unavailable = z.string().nullable().describe("Why this panel shows nothing (no settings, too little history), or null.");

export const KpiKey = z.enum(["revenue", "orders", "units", "average_order"]);

export const KpisPanel = z.object({
  kind: z.literal("kpis"),
  items: z.array(
    z.object({
      key: KpiKey,
      value: z.number().nullable().describe("This period. null when it can't be worked out (average order with no orders)."),
      previous: z.number().nullable().describe("The comparison period, or null when there is none."),
      change: z.number().nullable().describe("(value - previous) / previous as a fraction (0.12 = up 12%), or null."),
    }),
  ),
});

export const TrendPanel = z.object({
  kind: z.literal("trend"),
  points: z
    .array(z.object({ month: z.string().describe("YYYY-MM"), revenue: z.number(), orders: z.number().int() }))
    .describe("Revenue by month, oldest first: the period's months, or the 6 months ending with it when the period is shorter. At most 24."),
});

export const ForecastPanel = z.object({
  kind: z.literal("forecast"),
  method: z.string().describe("How the projection was made, in a sentence."),
  history: z.array(z.object({ month: z.string(), revenue: z.number() })).describe("The complete months the trend was fitted to, oldest first."),
  projection: z
    .array(z.object({ month: z.string(), revenue: z.number() }))
    .describe("The next months on that trend. A projection, not a promise: say so when you report it."),
  unavailable: Unavailable,
});

const Ranked = z.object({
  rows: z.array(z.object({ name: z.string(), revenue: z.number(), orders: z.number().int(), units: z.number().int() })),
  not_shown: z.object({ groups: z.number().int(), revenue: z.number() }).describe("The rest, added up."),
});
export const TopProductsPanel = Ranked.extend({ kind: z.literal("top_products") });
export const TopCustomersPanel = Ranked.extend({ kind: z.literal("top_customers") });

export const LargeOrdersPanel = z.object({
  kind: z.literal("large_orders"),
  threshold: z.number().nullable().describe("The company's large-sale threshold (orders at or above it), or null if not set."),
  orders: z.array(OrderSummary).describe("Orders at or above the threshold, newest first, at most 20."),
  matching: z.number().int().describe("How many orders in the period reach the threshold in all."),
  unavailable: Unavailable,
});

export const TargetProgressPanel = z.object({
  kind: z.literal("target_progress"),
  month: z.string().describe("The month measured, YYYY-MM."),
  target: z.number().nullable().describe("The company's monthly sales target, or null if not set."),
  revenue: z.number().describe("Revenue so far in the month."),
  orders: z.number().int(),
  days_elapsed: z.number().int(),
  days_in_month: z.number().int(),
  projected_month_end: z
    .number()
    .nullable()
    .describe("Revenue at the same daily pace for the whole month; null for a month already over."),
  unavailable: Unavailable,
});

export const DashboardPanel = z.discriminatedUnion("kind", [
  KpisPanel,
  TrendPanel,
  ForecastPanel,
  TopProductsPanel,
  TopCustomersPanel,
  LargeOrdersPanel,
  TargetProgressPanel,
]);
export type DashboardPanel = z.infer<typeof DashboardPanel>;

export const DashboardOutput = z.object({
  period: Period,
  comparison: Period.extend({ kind: CompareTo }).nullable().describe("The period the KPIs are compared with, or null."),
  currency: z.string().nullable().describe("The company's currency (ISO 4217), or null if settings aren't set up."),
  panels: z.array(DashboardPanel).describe("In the order asked for."),
});
export type DashboardOutput = z.infer<typeof DashboardOutput>;

// The arguments as the widget sees them (ontoolinput). Loose on purpose: the
// tool's own input schema is the one that enforces limits.
export const DashboardArgs = z.object({
  panels: z.array(z.string()).optional(),
  start_date: z.string().optional(),
  end_date: z.string().optional(),
  compare_to: z.string().optional(),
});
export type DashboardArgs = z.infer<typeof DashboardArgs>;
