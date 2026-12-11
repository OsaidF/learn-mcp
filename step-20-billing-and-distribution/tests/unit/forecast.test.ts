import { describe, expect, it } from "vitest";
import { comparisonPeriod, fillMonths, trendStartDate } from "../../src/db/dashboard";
import { addMonths, completeMonths, FORECAST_MIN_MONTHS, forecastRevenue } from "../../src/db/forecast";

// The dashboard's arithmetic (step 19): the forecast's straight line, which
// months count as complete, and the periods the KPIs compare with. Pure, so no
// database: tests/sales-dashboard.test.ts checks the tool against real orders.

describe("addMonths", () => {
  it("crosses year ends both ways", () => {
    expect(addMonths("2026-11", 3)).toBe("2027-02");
    expect(addMonths("2026-01", -1)).toBe("2025-12");
    expect(addMonths("2026-06", 0)).toBe("2026-06");
  });
});

describe("completeMonths", () => {
  const rows = [
    { month: "2026-01", revenue: 100 },
    { month: "2026-03", revenue: 300 },
    { month: "2026-04", revenue: 400 },
  ];

  it("fills a month with no orders as 0, and leaves out the month still running", () => {
    expect(completeMonths(rows, "2026-04-15")).toEqual([
      { month: "2026-01", revenue: 100 },
      { month: "2026-02", revenue: 0 },
      { month: "2026-03", revenue: 300 },
    ]);
  });

  it("counts the as-of month when as-of is its last day", () => {
    expect(completeMonths(rows, "2026-04-30").at(-1)).toEqual({ month: "2026-04", revenue: 400 });
  });
});

describe("forecastRevenue", () => {
  it("carries a perfect straight line forward exactly", () => {
    const months = Array.from({ length: 6 }, (_, i) => ({ month: addMonths("2026-01", i), revenue: 1000 + 100 * i }));
    const forecast = forecastRevenue(months);
    expect(forecast.ok).toBe(true);
    if (!forecast.ok) return;
    expect(forecast.projection).toEqual([
      { month: "2026-07", revenue: 1600 },
      { month: "2026-08", revenue: 1700 },
      { month: "2026-09", revenue: 1800 },
    ]);
    expect(forecast.method).toContain("2026-01 to 2026-06");
  });

  it("never projects below zero", () => {
    const falling = Array.from({ length: 5 }, (_, i) => ({ month: addMonths("2026-01", i), revenue: 400 - 100 * i }));
    const forecast = forecastRevenue(falling);
    expect(forecast.ok && forecast.projection.every((m) => m.revenue >= 0)).toBe(true);
  });

  it("uses only the last 12 months", () => {
    const months = Array.from({ length: 20 }, (_, i) => ({ month: addMonths("2025-01", i), revenue: i < 8 ? 99_999 : 500 }));
    const forecast = forecastRevenue(months);
    expect(forecast.history).toHaveLength(12);
    expect(forecast.ok && forecast.projection.every((m) => m.revenue === 500)).toBe(true);
  });

  it(`refuses with fewer than ${FORECAST_MIN_MONTHS} months rather than guess`, () => {
    const forecast = forecastRevenue([
      { month: "2026-01", revenue: 1 },
      { month: "2026-02", revenue: 2 },
      { month: "2026-03", revenue: 3 },
    ]);
    expect(forecast.ok).toBe(false);
    if (!forecast.ok) expect(forecast.reason).toMatch(/at least 4/);
  });
});

describe("comparisonPeriod", () => {
  it("compares a whole month with the whole month before", () => {
    expect(comparisonPeriod("2026-11-01", "2026-11-30", "previous_period")?.period).toEqual({ startDate: "2026-10-01", endDate: "2026-10-31" });
    expect(comparisonPeriod("2026-03-01", "2026-03-31", "previous_period")?.period).toEqual({ startDate: "2026-02-01", endDate: "2026-02-28" });
  });

  it("compares a quarter with the quarter before, across a year end", () => {
    expect(comparisonPeriod("2026-01-01", "2026-03-31", "previous_period")?.period).toEqual({ startDate: "2025-10-01", endDate: "2025-12-31" });
  });

  it("compares any other range with the same number of days just before", () => {
    expect(comparisonPeriod("2026-03-10", "2026-03-16", "previous_period")?.period).toEqual({ startDate: "2026-03-03", endDate: "2026-03-09" });
  });

  it("compares with the same dates a year earlier, keeping 29 February valid", () => {
    expect(comparisonPeriod("2028-02-01", "2028-02-29", "previous_year")?.period).toEqual({ startDate: "2027-02-01", endDate: "2027-02-28" });
  });

  it("has nothing to compare with for all time, or when asked for none", () => {
    expect(comparisonPeriod(undefined, undefined, "previous_period")).toBeNull();
    expect(comparisonPeriod("2026-01-01", "2026-01-31", "none")).toBeNull();
  });
});

describe("trendStartDate", () => {
  it("widens a short period to six months ending with it", () => {
    expect(trendStartDate("2026-11-01", "2026-11-30")).toBe("2026-06-01");
  });

  it("keeps a period that is already long enough", () => {
    expect(trendStartDate("2025-01-01", "2026-11-30")).toBe("2025-01-01");
    expect(trendStartDate(undefined, undefined)).toBeUndefined();
  });
});

describe("fillMonths", () => {
  const p = (month: string, revenue: number) => ({ month, revenue, orders: revenue > 0 ? 1 : 0 });
  it("fills months with no sales, across a year end", () => {
    expect(fillMonths([p("2025-12", 5), p("2026-02", 7)], "2025-11-01", "2026-02-28")).toEqual([
      p("2025-11", 0),
      p("2025-12", 5),
      p("2026-01", 0),
      p("2026-02", 7),
    ]);
  });
  it("spans the first to the last sale when there are no dates", () => {
    expect(fillMonths([p("2026-03", 1), p("2026-01", 2)], undefined, undefined).map((x) => x.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
  });
  it("keeps an empty result empty", () => {
    expect(fillMonths([], undefined, undefined)).toEqual([]);
  });
});
