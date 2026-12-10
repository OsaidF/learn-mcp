import { describe, expect, it } from "vitest";
import { buildReport, type PageTotals } from "../../src/reports/aggregate";
import { monthsOf, periodDates, periodProblem, yearPeriod } from "../../src/reports/period";
import { REPORT_TOP } from "../../src/schemas/sales-report";

// buildReport (step 13): merging the pages the Workflow read into the report.
// Pure, so no database: the Workflow tests (sales-report.test.ts) check it
// against real orders.

const empty = (): PageTotals => ({ orders: 0, units: 0, cents: 0, months: {}, products: {}, customers: {} });

describe("buildReport", () => {
  it("adds pages up exactly, in cents, so no floating-point noise creeps in", () => {
    // 10 cents + 20 cents is 30 cents; in dollars, 0.1 + 0.2 is 0.30000000000000004.
    const a = { ...empty(), orders: 1, units: 1, cents: 10, months: { "2025-01": { orders: 1, units: 1, cents: 10 } } };
    const b = { ...empty(), orders: 1, units: 1, cents: 20, months: { "2025-01": { orders: 1, units: 1, cents: 20 } } };
    const report = buildReport(yearPeriod(2025), [a, b]);
    expect(report.revenue).toBe(0.3);
    expect(report.months[0]).toEqual({ month: "2025-01", orders: 2, units: 2, revenue: 0.3 });
  });

  it("merges a product or customer that appears on more than one page", () => {
    const page = (cents: number): PageTotals => ({
      ...empty(),
      orders: 1,
      units: 2,
      cents,
      products: { "7": { name: "Widget", orders: 1, units: 2, cents } },
      customers: { "3": { name: "Alder Foods", orders: 1, cents } },
    });
    const report = buildReport(yearPeriod(2025), [page(2000), page(2550)]);
    expect(report.top_products).toEqual([{ product: "Widget", orders: 2, units: 4, revenue: 45.5 }]);
    expect(report.top_customers).toEqual([{ customer: "Alder Foods", orders: 2, revenue: 45.5 }]);
    expect(report).toMatchObject({ orders: 2, units: 4, revenue: 45.5, products: 1, customers: 1, pages: 2 });
  });

  it("lists all 12 months, a month with no orders as zeros", () => {
    const report = buildReport(yearPeriod(2025), [{ ...empty(), months: { "2025-03": { orders: 4, units: 9, cents: 12345 } } }]);
    expect(report.months.map((m) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`));
    expect(report.months[1]).toEqual({ month: "2025-02", orders: 0, units: 0, revenue: 0 });
    expect(report.months[2]).toEqual({ month: "2025-03", orders: 4, units: 9, revenue: 123.45 });
  });

  it(`keeps the top ${REPORT_TOP} products, ranked by revenue then name, and sums the rest`, () => {
    const products: PageTotals["products"] = {};
    // 25 products; product i earned i dollars, and two tie at the top.
    for (let i = 1; i <= 25; i++) products[String(i)] = { name: `P${String(i).padStart(2, "0")}`, orders: 1, units: 1, cents: i * 100 };
    products["26"] = { name: "A-tie", orders: 1, units: 1, cents: 2500 };
    const report = buildReport(yearPeriod(2025), [{ ...empty(), products }]);
    expect(report.top_products).toHaveLength(REPORT_TOP);
    expect(report.top_products.slice(0, 3).map((p) => p.product)).toEqual(["A-tie", "P25", "P24"]);
    // Not shown: P01..P06, 1 + 2 + ... + 6 dollars.
    expect(report.other_products).toEqual({ products: 6, revenue: 21 });
    expect(report.products).toBe(26);
  });

  it("gives the same report for the same pages, whatever order they are merged in", () => {
    const a = { ...empty(), customers: { "1": { name: "B", orders: 1, cents: 500 } } };
    const b = { ...empty(), customers: { "2": { name: "A", orders: 1, cents: 500 } } };
    expect(buildReport(yearPeriod(2025), [a, b])).toEqual(buildReport(yearPeriod(2025), [b, a]));
  });

  it("builds an empty report for a year with no orders", () => {
    const report = buildReport(yearPeriod(2024), [empty()]);
    expect(report).toMatchObject({ orders: 0, revenue: 0, top_products: [], other_products: { products: 0, revenue: 0 } });
    expect(report.months).toHaveLength(12);
  });
});

describe("report periods", () => {
  it("lists every month across a year boundary, and ends on the first day after the last month", () => {
    const period = { from_month: "2025-11", to_month: "2026-02" };
    expect(monthsOf(period)).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(periodDates(period)).toEqual({ start: "2025-11-01", end: "2026-03-01" });
    expect(periodDates(yearPeriod(2025))).toEqual({ start: "2025-01-01", end: "2026-01-01" });
  });

  it("builds an 18-month report with a line for every month", () => {
    const report = buildReport({ from_month: "2025-01", to_month: "2026-06" }, [{ orders: 0, units: 0, cents: 0, months: {}, products: {}, customers: {} }]);
    expect(report).toMatchObject({ year: 2025, from_month: "2025-01", to_month: "2026-06" });
    expect(report.months).toHaveLength(18);
    expect(report.months.at(-1)?.month).toBe("2026-06");
  });

  it("refuses backwards, too long and future periods", () => {
    const now = new Date("2026-12-08T00:00:00Z");
    expect(periodProblem({ from_month: "2026-03", to_month: "2026-01" }, now)).toContain("Swap");
    expect(periodProblem({ from_month: "2022-01", to_month: "2025-01" }, now)).toContain("at most 36");
    expect(periodProblem({ from_month: "2027-01", to_month: "2027-03" }, now)).toContain("hasn't started");
    expect(periodProblem({ from_month: "2024-01", to_month: "2026-12" }, now)).toBeNull();
  });
});
