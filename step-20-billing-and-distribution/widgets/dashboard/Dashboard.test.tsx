import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardOutput } from "../../src/schemas/dashboard";
import { failed, hostApp, ok, sendResult } from "../test/fake-host";
import { Dashboard } from "./Dashboard";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const dashboard = (panels: DashboardOutput["panels"]): DashboardOutput => ({
  period: { startDate: "2026-10-01", endDate: "2026-12-31" },
  comparison: { kind: "previous_period", startDate: "2026-07-01", endDate: "2026-09-30" },
  currency: "PKR",
  panels,
});

describe("sales dashboard widget", () => {
  it("shows the panels in the order the model chose, with the period and currency", () => {
    render(<Dashboard />);
    sendResult(
      ok(
        dashboard([
          { kind: "top_customers", rows: [{ name: "Harbor Lane Café", revenue: 900, orders: 3, units: 9 }], not_shown: { groups: 0, revenue: 0 } },
          {
            kind: "kpis",
            items: [
              { key: "revenue", value: 1200, previous: 1000, change: 0.2 },
              { key: "orders", value: 10, previous: 10, change: 0 },
              { key: "units", value: 40, previous: null, change: null },
              { key: "average_order", value: 120, previous: 100, change: 0.2 },
            ],
          },
        ]),
      ),
    );
    const headings = screen.getAllByRole("heading").map((h) => h.textContent);
    expect(headings[0]).toBe("Sales dashboard");
    expect(headings[1]).toBe("Top customers");
    expect(document.body.textContent).toContain("amounts in PKR");
    expect(screen.getByLabelText("Sales totals").textContent).toContain("▲ 20% vs previous period");
    // The widget only shows: it calls nothing.
    expect(hostApp().callServerTool).not.toHaveBeenCalled();
  });

  it("labels a forecast as projected, never as a recorded number", () => {
    render(<Dashboard />);
    sendResult(
      ok(
        dashboard([
          {
            kind: "forecast",
            method: "A straight-line trend through the last 4 complete months.",
            history: ["2026-08", "2026-09", "2026-10", "2026-11"].map((month, i) => ({ month, revenue: 100 * (i + 1) })),
            projection: [{ month: "2026-12", revenue: 500 }],
            unavailable: null,
          },
        ]),
      ),
    );
    expect(document.body.textContent).toContain("projected");
    expect(document.body.textContent).toContain("straight-line trend");
  });

  it("says why a panel is empty instead of showing zeros", () => {
    render(<Dashboard />);
    sendResult(
      ok(
        dashboard([
          { kind: "large_orders", threshold: null, orders: [], matching: 0, unavailable: "The company's large-sale threshold isn't set yet." },
        ]),
      ),
    );
    expect(document.body.textContent).toContain("threshold isn't set yet");
  });

  it("shows stored names as text, never as HTML", () => {
    render(<Dashboard />);
    sendResult(
      ok(dashboard([{ kind: "top_products", rows: [{ name: "<img src=x onerror=alert(1)>", revenue: 5, orders: 1, units: 1 }], not_shown: { groups: 0, revenue: 0 } }])),
    );
    expect(document.querySelector("img")).toBeNull();
  });

  it("shows the tool's own error", () => {
    render(<Dashboard />);
    sendResult(failed("start_date (2026-12-01) is after end_date (2026-11-01)."));
    expect(screen.getByRole("alert").textContent).toContain("is after end_date");
  });
});
