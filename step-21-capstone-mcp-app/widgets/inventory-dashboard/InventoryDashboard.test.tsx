import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardOutput } from "../../src/schemas/inventory";
import { failed, hostApp, ok, sendResult } from "../test/fake-host";
import { InventoryDashboard } from "./InventoryDashboard";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const overview: DashboardOutput = {
  period: "30d",
  currency: "USD",
  kpis: { stock_value: 1234.5, items_low: 2, open_po_value: 117, open_pos: 1, late_deliveries: 1, units_sold: 40, units_received: 20 },
  low_items: [{ sku: "DRILLBIT-SET-21", name: "Drill bit set", on_hand: 2, reorder_point: 3 }],
  late_orders: [{ po_number: "PO-1001", supplier: "Summit Tools", due_date: "2026-12-01", days_late: 10 }],
  recent_alerts: [{ name: "stock.low", at: "2026-12-10T09:00:00.000Z", summary: "<b>HAMMER-16OZ</b> is low" }],
};

describe("inventory dashboard (get_inventory_dashboard)", () => {
  it("shows the six totals, what's low, what's late and the alerts", () => {
    render(<InventoryDashboard />);
    sendResult(ok(overview));
    for (const label of ["Stock value", "Items low", "Open orders", "Late deliveries", "Units sold", "Units received"]) {
      expect(document.body.textContent).toContain(label);
    }
    expect(document.body.textContent).toContain("Drill bit set");
    expect(document.body.textContent).toContain("10");
    // Alert summaries are stored text: shown as text.
    expect(document.querySelector("b")).toBeNull();
    expect(document.body.textContent).toContain("<b>HAMMER-16OZ</b> is low");
  });

  it("switches the period by calling the tool again", async () => {
    render(<InventoryDashboard />);
    sendResult(ok(overview));
    hostApp().callServerTool.mockResolvedValue(ok({ ...overview, period: "7d", kpis: { ...overview.kpis, units_sold: 9 } }));
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(hostApp().updateModelContext).toHaveBeenCalledOnce());
    expect(hostApp().callServerTool).toHaveBeenCalledWith({ name: "get_inventory_dashboard", arguments: { period: "7d" } });
  });

  it("opens a late order and a low product by identifier only", async () => {
    render(<InventoryDashboard />);
    sendResult(ok(overview));
    fireEvent.click(screen.getByRole("button", { name: "Open PO-1001" }));
    fireEvent.click(screen.getByRole("button", { name: "Details of DRILLBIT-SET-21" }));
    await waitFor(() => expect(hostApp().sendMessage).toHaveBeenCalledTimes(2));
    const sent = JSON.stringify(hostApp().sendMessage.mock.calls);
    expect(sent).toContain("Show purchase order PO-1001.");
    expect(sent).toContain("Show product DRILLBIT-SET-21.");
    expect(sent).not.toContain("Summit Tools");
    expect(sent).not.toContain("Drill bit set");
  });

  it("shows the refusal a staff member gets", () => {
    render(<InventoryDashboard />);
    sendResult(failed("Forbidden (403): only a manager or the owner can see the inventory dashboard"));
    expect(document.body.textContent).toContain("only a manager or the owner");
  });
});
