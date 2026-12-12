// Number and date formatting for widgets, in the viewer's own locale
// (the browser's), with no host-specific APIs.
//
// Every library component that shows a value takes a `format` (ValueFormat)
// instead of a ready-made string, so one table column, KPI card or chart
// formats money, counts and dates exactly like every other.

export type ValueFormat = "money" | "count" | "percent" | "date" | "text" | "mono";

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const compactNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const day = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const monthShort = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

/** 1234.5 -> "1,234.50". No currency symbol: a widget adds the company's currency code where it knows it. */
export function formatMoney(value: number): string {
  return money.format(value);
}

export function formatCount(value: number): string {
  return whole.format(value);
}

/** A fraction as a percentage: 0.125 -> "12.5%". */
export function formatPercent(fraction: number): string {
  return percent.format(fraction);
}

/** 125000 -> "125K": for chart axes, where space is short. */
export function formatCompact(value: number): string {
  return compactNumber.format(value);
}

/** "2026-03-07" -> "Mar 7, 2026" (or the viewer's local style). Read as UTC so the day never shifts. */
export function formatDay(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? isoDate : day.format(date);
}

/** Any value in one of the shared formats. null and undefined show as a dash. */
export function formatValue(value: string | number | null | undefined, format: ValueFormat = "text"): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    if (format === "money") return formatMoney(value);
    if (format === "count") return formatCount(value);
    if (format === "percent") return formatPercent(value);
    return String(value);
  }
  return format === "date" ? formatDay(value) : value;
}

/** A change as words and an arrow: 0.12 -> "▲ 12%", -0.05 -> "▼ 5%", 0 -> "no change". */
export function formatChange(fraction: number): string {
  if (fraction === 0) return "no change";
  return `${fraction > 0 ? "▲" : "▼"} ${formatPercent(Math.abs(fraction))}`;
}

/** A period from two optional YYYY-MM-DD dates: "Jan 1, 2026 – Mar 31, 2026", or "all time". */
export function describePeriod(startDate?: string | null, endDate?: string | null): string {
  if (!startDate && !endDate) return "all time";
  return `${startDate ? formatDay(startDate) : "first order"} – ${endDate ? formatDay(endDate) : "latest"}`;
}

function monthDate(yearMonth: string): Date | null {
  const date = new Date(`${yearMonth}-01T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "2026-03" -> "Mar"; January also shows the year ("Jan ’26") so an axis reads across years. */
export function shortMonth(yearMonth: string): string {
  const date = monthDate(yearMonth);
  if (!date) return yearMonth;
  const text = monthShort.format(date);
  return date.getUTCMonth() === 0 ? `${text} ’${String(date.getUTCFullYear()).slice(2)}` : text;
}

/** "2026-03" -> "March 2026". */
export function longMonth(yearMonth: string): string {
  const date = monthDate(yearMonth);
  return date ? monthLong.format(date) : yearMonth;
}

/** The text of a failed tool call, written by the server for people and the model alike. */
export function errorText(result: { content?: { type: string; text?: string }[] }, fallback: string): string {
  const block = result.content?.find((b) => b.type === "text");
  return block && "text" in block && block.text ? block.text : fallback;
}
