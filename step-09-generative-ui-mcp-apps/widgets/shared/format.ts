// Number and date formatting for widgets, in the viewer's own locale
// (the browser's), with no host-specific APIs.

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const day = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

/** 1234.5 -> "1,234.50". No currency symbol: list_orders doesn't say which currency. */
export function formatMoney(value: number): string {
  return money.format(value);
}

export function formatCount(value: number): string {
  return whole.format(value);
}

/** "2026-03-07" -> "Mar 7, 2026" (or the viewer's local style). Read as UTC so the day never shifts. */
export function formatDay(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? isoDate : day.format(date);
}
