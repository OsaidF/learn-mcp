import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SalesSummaryOutput } from "../../src/schemas/sales";
import { failed, hostApp, ok, sendInput, sendResult } from "../test/fake-host";
import { SalesChart } from "./SalesChart";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const byProduct: SalesSummaryOutput = {
  group_by: "product",
  period: { startDate: "2026-01-01", endDate: "2026-03-31" },
  totals: { orders: 12, units: 40, revenue: 1234.5, first_order: "2026-01-03", last_order: "2026-03-28" },
  columns: ["product", "orders", "units", "revenue"],
  rows: [
    { product: "Espresso Beans 1kg", orders: 8, units: 30, revenue: 1000 },
    { product: "Paper Filters", orders: 4, units: 10, revenue: 234.5 },
  ],
  not_shown: { groups: 0, revenue: 0 },
};

describe("sales chart widget", () => {
  it("shows the period's revenue and each group", () => {
    render(<SalesChart />);
    sendResult(ok(byProduct));
    expect(document.body.textContent).toContain("Espresso Beans 1kg");
    expect(document.body.textContent).toContain("Paper Filters");
    expect(screen.getByRole("button", { name: "Product" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the tool's own error", () => {
    render(<SalesChart />);
    sendResult(failed("group_by must be month, product or customer."));
    expect(screen.getByRole("alert").textContent).toContain("group_by");
  });

  it("regroups with get_sales_summary for the same period and limit", async () => {
    render(<SalesChart />);
    sendInput({ group_by: "product", limit: 5 });
    sendResult(ok(byProduct));
    hostApp().callServerTool.mockResolvedValue(
      ok({ ...byProduct, group_by: "customer", columns: ["customer", "orders", "units", "revenue"], rows: [{ customer: "Harbor Lane Café", orders: 12, units: 40, revenue: 1234.5 }] }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Customer" }));

    await waitFor(() => expect(document.body.textContent).toContain("Harbor Lane Café"));
    expect(hostApp().callServerTool).toHaveBeenCalledWith({
      name: "get_sales_summary",
      arguments: { group_by: "customer", start_date: "2026-01-01", end_date: "2026-03-31", limit: 5 },
    });
  });

  it("shows a product name as text, never as HTML", () => {
    render(<SalesChart />);
    sendResult(ok({ ...byProduct, rows: [{ product: "<b>Bold</b><img src=x>", orders: 1, units: 1, revenue: 1 }] }));
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("b")).toBeNull();
  });
});
