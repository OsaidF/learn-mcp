import { z } from "zod";

// The months a sales report covers: whole months, from the first to the last
// (both included). start_sales_report's reports are one calendar year;
// generate_sales_report's may be any range up to MAX_MONTHS, and one longer
// than CONFIRM_ABOVE_MONTHS waits for the user to confirm its size first.

/** The longest report: three years. A run reads at most 500 pages (aggregate.ts), so the cap is on time, not size. */
export const MAX_MONTHS = 36;

/** A report longer than this (more than a year of orders) asks the user to confirm its size before it is built. */
export const CONFIRM_ABOVE_MONTHS = 12;

export const Month = z.string().regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/, "A month as YYYY-MM, e.g. 2026-03.");

export const ReportPeriod = z.object({
  from_month: Month.describe("The first month in the report, YYYY-MM."),
  to_month: Month.describe("The last month in the report, YYYY-MM (included)."),
});
export type ReportPeriod = z.infer<typeof ReportPeriod>;

const parse = (month: string) => ({ y: Number(month.slice(0, 4)), m: Number(month.slice(5, 7)) });
const fmt = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

/** The calendar year as a period. */
export function yearPeriod(year: number): ReportPeriod {
  return { from_month: `${year}-01`, to_month: `${year}-12` };
}

/** How many months the period covers, both ends included. */
export function monthCount(period: ReportPeriod): number {
  const a = parse(period.from_month);
  const b = parse(period.to_month);
  return (b.y - a.y) * 12 + (b.m - a.m) + 1;
}

/** Every month in the period, oldest first: the report's month table has one line each, zeros included. */
export function monthsOf(period: ReportPeriod): string[] {
  const { y, m } = parse(period.from_month);
  return Array.from({ length: monthCount(period) }, (_, i) => fmt(y + Math.floor((m - 1 + i) / 12), ((m - 1 + i) % 12) + 1));
}

/** The dates SQL filters on: the first day of the first month, and the first day AFTER the last (exclusive). */
export function periodDates(period: ReportPeriod): { start: string; end: string } {
  const { y, m } = parse(period.to_month);
  return { start: `${period.from_month}-01`, end: `${m === 12 ? fmt(y + 1, 1) : fmt(y, m + 1)}-01` };
}

/** "2025" for a calendar year, else "2025-01 to 2026-06". */
export function periodLabel(period: ReportPeriod): string {
  const year = period.from_month.slice(0, 4);
  return period.from_month === `${year}-01` && period.to_month === `${year}-12` ? year : `${period.from_month} to ${period.to_month}`;
}

/** Why a period can't be reported on, or null if it can. `now` is passed in so tests can pin it. */
export function periodProblem(period: ReportPeriod, now = new Date()): string | null {
  const months = monthCount(period);
  if (months < 1) return `The period ends (${period.to_month}) before it starts (${period.from_month}). Swap them.`;
  if (months > MAX_MONTHS) return `That is ${months} months; a report covers at most ${MAX_MONTHS}. Split it into shorter reports.`;
  const thisMonth = fmt(now.getUTCFullYear(), now.getUTCMonth() + 1);
  if (period.from_month > thisMonth) return `${period.from_month} hasn't started yet. Pick a period that starts by ${thisMonth}.`;
  return null;
}
