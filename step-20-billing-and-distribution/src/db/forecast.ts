// The forecast panel's arithmetic (step 19). Plain, checkable maths, not a
// model's guess: a straight line fitted by least squares to the last complete
// months' revenue, carried forward a few months. It refuses with too little
// history rather than draw a line through two points.
//
// Pure functions, no database: src/db/dashboard.ts reads the months and the
// unit tests (tests/unit/forecast.test.ts) check the maths.

export const FORECAST_MIN_MONTHS = 4;
export const FORECAST_MAX_MONTHS = 12;
export const FORECAST_AHEAD = 3;

export type MonthRevenue = { month: string; revenue: number };

export type Forecast =
  | { ok: true; method: string; history: MonthRevenue[]; projection: MonthRevenue[] }
  | { ok: false; reason: string; history: MonthRevenue[] };

/** "2026-03" plus n months -> "2026-06" (n may be negative). */
export function addMonths(month: string, n: number): string {
  const [year, m] = month.split("-").map(Number) as [number, number];
  const index = year * 12 + (m - 1) + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/**
 * The complete months before `asOf` (YYYY-MM-DD), oldest first, with months
 * that had no orders filled in as 0 (a gap is a real zero, and skipping it
 * would bend the line). The month containing asOf counts as complete only if
 * asOf is its last day.
 */
export function completeMonths(rows: MonthRevenue[], asOf: string): MonthRevenue[] {
  if (rows.length === 0) return [];
  const asOfMonth = asOf.slice(0, 7);
  const lastDay = new Date(Date.UTC(Number(asOf.slice(0, 4)), Number(asOf.slice(5, 7)), 0)).getUTCDate();
  const lastComplete = Number(asOf.slice(8, 10)) === lastDay ? asOfMonth : addMonths(asOfMonth, -1);

  const byMonth = new Map(rows.map((r) => [r.month, r.revenue]));
  const first = rows.reduce((min, r) => (r.month < min ? r.month : min), rows[0]!.month);
  const months: MonthRevenue[] = [];
  for (let month = first; month <= lastComplete; month = addMonths(month, 1)) {
    months.push({ month, revenue: byMonth.get(month) ?? 0 });
  }
  return months;
}

/** Fit y = a + b·x to the last FORECAST_MAX_MONTHS complete months and project FORECAST_AHEAD more. */
export function forecastRevenue(months: MonthRevenue[]): Forecast {
  const history = months.slice(-FORECAST_MAX_MONTHS);
  if (history.length < FORECAST_MIN_MONTHS) {
    return {
      ok: false,
      history,
      reason: `A forecast needs at least ${FORECAST_MIN_MONTHS} complete months of sales; this company has ${history.length}.`,
    };
  }
  const n = history.length;
  const meanX = (n - 1) / 2;
  const meanY = history.reduce((sum, m) => sum + m.revenue, 0) / n;
  let num = 0;
  let den = 0;
  history.forEach((m, x) => {
    num += (x - meanX) * (m.revenue - meanY);
    den += (x - meanX) ** 2;
  });
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  const last = history[n - 1]!.month;
  const projection = Array.from({ length: FORECAST_AHEAD }, (_, i) => ({
    month: addMonths(last, i + 1),
    // Revenue can't go below zero, whatever the line says; rounded to cents.
    revenue: Math.max(0, Math.round((intercept + slope * (n + i)) * 100) / 100),
  }));
  return {
    ok: true,
    history,
    projection,
    method: `A straight-line trend (least squares) through the last ${n} complete months (${history[0]!.month} to ${last}), carried forward ${FORECAST_AHEAD} months. It assumes the recent trend continues and knows nothing about seasons, promotions or new customers.`,
  };
}
