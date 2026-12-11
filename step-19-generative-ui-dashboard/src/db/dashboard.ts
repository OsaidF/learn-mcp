import { addMonths, completeMonths, forecastRevenue, type MonthRevenue } from "./forecast";
import { listOrders } from "./orders";
import { answerQuestion } from "./questions";
import { readSettings } from "./settings";
import { salesSummary, type Summary } from "./summary";
import type { Tx } from "./tenant";
import type { CompareTo, DashboardOutput, DashboardPanel, PanelKind } from "../schemas/dashboard";

// show_sales_dashboard's data (step 19, DASHBOARD.md): the panels the model
// asked for, built inside ONE read transaction for the caller's company
// (src/tools/sales-dashboard.ts opens it with forTenant), so every panel shows
// the same moment and nothing here can name another company. No new SQL for
// sales: the panels reuse the reviewed queries behind get_sales_summary,
// list_orders and answer_business_question, and read the company's settings.

/** Top products or customers per panel; the rest are added up. */
export const DASHBOARD_TOP = 5;
/** The trend panel shows at least this many months, ending with the period. */
export const TREND_MIN_MONTHS = 6;
/** Large orders listed per panel; the panel also says how many match in all. */
export const DASHBOARD_LARGE_ORDERS = 20;

export type DashboardRequest = {
  panels: PanelKind[];
  startDate?: string;
  endDate?: string;
  compareTo: CompareTo;
  /** Today, YYYY-MM-DD (UTC). Passed in, so tests can fix it. */
  today: string;
};

type Period = { startDate?: string; endDate?: string };

export async function buildDashboard(tx: Tx, request: DashboardRequest): Promise<DashboardOutput> {
  const { startDate, endDate } = request;
  const settings = await readSettings(tx);
  const comparison = comparisonPeriod(startDate, endDate, request.compareTo);

  // Read each summary once, however many panels use it.
  let current: Promise<Summary> | undefined;
  const currentByMonth = () => (current ??= salesSummary(tx, "month", { startDate, endDate, limit: 1 }));

  const panels: DashboardPanel[] = [];
  for (const kind of request.panels) {
    switch (kind) {
      case "kpis": {
        const now = await currentByMonth();
        const before = comparison ? await salesSummary(tx, "month", { ...comparison.period, limit: 1 }) : null;
        panels.push({ kind, items: kpis(now, before) });
        break;
      }
      case "trend": {
        // At least TREND_MIN_MONTHS ending with the period, so a one-month review still shows a trend.
        const trendStart = trendStartDate(startDate, endDate);
        const now = trendStart === startDate ? await currentByMonth() : await salesSummary(tx, "month", { startDate: trendStart, endDate, limit: 1 });
        const points = now.rows.map((r) => ({ month: String(r.month), revenue: Number(r.revenue ?? 0), orders: Number(r.orders ?? 0) }));
        panels.push({ kind, points: fillMonths(points, trendStart, endDate) });
        break;
      }
      case "forecast":
        panels.push(await forecastPanel(tx, endDate ?? request.today));
        break;
      case "top_products":
      case "top_customers": {
        const groupBy = kind === "top_products" ? "product" : "customer";
        const summary = await salesSummary(tx, groupBy, { startDate, endDate, limit: DASHBOARD_TOP });
        panels.push({
          kind,
          rows: summary.rows.map((r) => ({
            name: String(r[groupBy] ?? ""),
            revenue: Number(r.revenue ?? 0),
            orders: Number(r.orders ?? 0),
            units: Number(r.units ?? 0),
          })),
          not_shown: summary.notShown,
        });
        break;
      }
      case "large_orders": {
        const threshold = settings?.sales_threshold ?? null;
        if (threshold === null) {
          panels.push({
            kind,
            threshold,
            orders: [],
            matching: 0,
            unavailable: "The company's large-sale threshold isn't set yet, so there's no line between large and other orders.",
          });
          break;
        }
        const page = await listOrders(tx, { startDate, endDate, minTotal: threshold }, DASHBOARD_LARGE_ORDERS, undefined);
        panels.push({ kind, threshold, orders: page.orders, matching: page.matching ?? page.orders.length, unavailable: null });
        break;
      }
      case "target_progress":
        panels.push(await targetPanel(tx, endDate ?? request.today, request.today, settings?.monthly_sales_target ?? null));
        break;
    }
  }

  return {
    period: { startDate: startDate ?? null, endDate: endDate ?? null },
    comparison: comparison ? { kind: request.compareTo, startDate: comparison.period.startDate ?? null, endDate: comparison.period.endDate ?? null } : null,
    currency: settings?.currency ?? null,
    panels,
  };
}

/**
 * The period to compare with. previous_year: the same dates a year earlier.
 * previous_period: for whole calendar months (a month, a quarter), the same
 * number of whole months just before, so November compares with all of
 * October; for any other range, the same number of days just before. Needs
 * both dates: "all time" has nothing before it.
 */
export function comparisonPeriod(startDate: string | undefined, endDate: string | undefined, compareTo: CompareTo): { period: Period } | null {
  if (compareTo === "none" || !startDate || !endDate) return null;
  if (compareTo === "previous_year") return { period: { startDate: shiftYears(startDate, -1), endDate: shiftYears(endDate, -1) } };
  if (startDate.endsWith("-01") && endDate === lastDayOf(endDate.slice(0, 7))) {
    const months = monthIndex(endDate) - monthIndex(startDate) + 1;
    const firstMonth = addMonths(startDate.slice(0, 7), -months);
    return { period: { startDate: `${firstMonth}-01`, endDate: lastDayOf(addMonths(startDate.slice(0, 7), -1)) } };
  }
  const days = dayNumber(endDate) - dayNumber(startDate) + 1;
  return { period: { startDate: fromDayNumber(dayNumber(startDate) - days), endDate: fromDayNumber(dayNumber(startDate) - 1) } };
}

function kpis(now: Summary, before: Summary | null) {
  const pick = (s: Summary) => ({
    revenue: s.totals.revenue,
    orders: s.totals.orders,
    units: s.totals.units,
    average_order: s.totals.orders > 0 ? Math.round((s.totals.revenue / s.totals.orders) * 100) / 100 : null,
  });
  const a = pick(now);
  const b = before ? pick(before) : null;
  return (["revenue", "orders", "units", "average_order"] as const).map((key) => {
    const value = a[key];
    const previous = b ? b[key] : null;
    const change = value !== null && previous !== null && previous !== 0 ? Math.round(((value - previous) / previous) * 1000) / 1000 : null;
    return { key, value, previous, change };
  });
}

async function forecastPanel(tx: Tx, asOf: string): Promise<DashboardPanel> {
  // Every month up to asOf; forecastRevenue keeps the last complete ones.
  // monthly_revenue isn't a ranked question, so it ignores the limit (which
  // the type still asks for) and returns every month.
  const rows = await answerQuestion(tx, "monthly_revenue", { endDate: asOf, limit: 1 });
  const months: MonthRevenue[] = rows.map((r) => ({ month: String(r.month), revenue: Number(r.revenue ?? 0) }));
  const result = forecastRevenue(completeMonths(months, asOf));
  return result.ok
    ? { kind: "forecast", method: result.method, history: result.history, projection: result.projection, unavailable: null }
    : { kind: "forecast", method: "", history: result.history, projection: [], unavailable: result.reason };
}

async function targetPanel(tx: Tx, inMonthOf: string, today: string, target: number | null): Promise<DashboardPanel> {
  const month = inMonthOf.slice(0, 7);
  const first = `${month}-01`;
  const daysInMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const last = `${month}-${String(daysInMonth).padStart(2, "0")}`;
  // A month in the past is over; this month counts to today; a future month hasn't started.
  const daysElapsed = today >= last ? daysInMonth : today < first ? 0 : Number(today.slice(8, 10));
  const summary = await salesSummary(tx, "month", { startDate: first, endDate: last, limit: 1 });
  const revenue = summary.totals.revenue;
  const projected = daysElapsed > 0 && daysElapsed < daysInMonth ? Math.round((revenue / daysElapsed) * daysInMonth * 100) / 100 : null;
  return {
    kind: "target_progress",
    month,
    target,
    revenue,
    orders: summary.totals.orders,
    days_elapsed: daysElapsed,
    days_in_month: daysInMonth,
    projected_month_end: projected,
    unavailable: target === null ? "The company has no monthly sales target yet (an admin sets it with update_company_settings)." : null,
  };
}

/**
 * A month with no sales has no row, but a chart that skips it hides a bad
 * month. Fill every month from the period's start (or the first sale) to its
 * end (or the last sale) with zeros where there were no orders.
 */
export function fillMonths<P extends { month: string; revenue: number; orders: number }>(
  points: P[],
  startDate: string | undefined,
  endDate: string | undefined,
): { month: string; revenue: number; orders: number }[] {
  const months = points.map((p) => p.month).sort();
  const first = startDate?.slice(0, 7) ?? months[0];
  const last = endDate?.slice(0, 7) ?? months.at(-1);
  if (!first || !last) return points;
  const byMonth = new Map(points.map((p) => [p.month, p]));
  const filled: { month: string; revenue: number; orders: number }[] = [];
  for (let month = first; month <= last; month = addMonths(month, 1)) {
    const p = byMonth.get(month);
    filled.push({ month, revenue: p?.revenue ?? 0, orders: p?.orders ?? 0 });
  }
  return filled;
}

/** The trend's first day: the period's start, or earlier when the period is shorter than TREND_MIN_MONTHS. */
export function trendStartDate(startDate: string | undefined, endDate: string | undefined): string | undefined {
  if (!startDate || !endDate) return startDate;
  const earliest = `${addMonths(endDate.slice(0, 7), -(TREND_MIN_MONTHS - 1))}-01`;
  return earliest < startDate ? earliest : startDate;
}

/** "2026-02" -> "2026-02-28". */
function lastDayOf(month: string): string {
  const days = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return `${month}-${String(days).padStart(2, "0")}`;
}
function monthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}
function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}
function fromDayNumber(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}
/** The same date n years away; 29 February becomes 28 February in a non-leap year. */
function shiftYears(date: string, years: number): string {
  const year = Number(date.slice(0, 4)) + years;
  const month = Number(date.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${date.slice(5, 7)}-${String(Math.min(Number(date.slice(8, 10)), lastDay)).padStart(2, "0")}`;
}
