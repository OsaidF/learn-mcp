import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PurchaseOrder, SuggestReordersOutput } from "../../src/schemas/inventory";
import { failed, hostApp, ok, sendResult } from "../test/fake-host";
import { ReorderForm } from "./ReorderForm";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const suggestion: SuggestReordersOutput = {
  suppliers: [
    {
      supplier: "Summit Tools",
      lead_time_days: 7,
      lines: [
        { sku: "DRILLBIT-SET-21", name: "Drill bit set", on_hand: 2, on_order: 0, reorder_point: 3, suggested_qty: 8, unit_price: 18.19 },
        { sku: "HAMMER-16OZ", name: "Claw hammer", on_hand: 4, on_order: 0, reorder_point: 4, suggested_qty: 12, unit_price: 14.5 },
      ],
      total: 319.52,
    },
  ],
  without_supplier: ["TAPE-25M"],
};

const draft: PurchaseOrder = {
  po_number: "PO-1003",
  supplier: "Summit Tools",
  status: "draft",
  total: 145.52,
  currency: "USD",
  notes: null,
  expected_date: null,
  created_at: "2026-12-11T09:00:00.000Z",
  created_by_you: true,
  approved_at: null,
  lines: [],
  next_steps: [],
  actions: ["submit", "cancel"],
};

const create = () => fireEvent.click(screen.getByRole("button", { name: "Create draft PO" }));

describe("reorder form (suggest_reorders)", () => {
  it("creates one draft with the quantities the user chose, and lines set to 0 left out", async () => {
    render(<ReorderForm />);
    sendResult(ok(suggestion));
    expect(document.body.textContent).toContain("TAPE-25M");
    fireEvent.change(screen.getByLabelText("Quantity of HAMMER-16OZ"), { target: { value: "0" } });
    hostApp().callServerTool.mockResolvedValue(ok(draft));
    const button = screen.getByRole("button", { name: "Create draft PO" });
    fireEvent.click(button);
    fireEvent.click(button); // a quick second click sends nothing more
    await waitFor(() => expect(document.body.textContent).toContain("Draft PO-1003 created"));
    expect(hostApp().callServerTool).toHaveBeenCalledOnce();
    expect(hostApp().callServerTool).toHaveBeenCalledWith({
      name: "create_purchase_order",
      arguments: { supplier: "Summit Tools", lines: [{ sku: "DRILLBIT-SET-21", qty: 8 }] },
    });
    expect(JSON.stringify(hostApp().updateModelContext.mock.calls[0])).toContain("PO-1003");
  });

  it("won't send a quantity that isn't a whole number", () => {
    render(<ReorderForm />);
    sendResult(ok(suggestion));
    fireEvent.change(screen.getByLabelText("Quantity of DRILLBIT-SET-21"), { target: { value: "2.5" } });
    expect(document.body.textContent).toContain("Use a whole number");
    expect(screen.getByRole("button", { name: "Create draft PO" }).hasAttribute("disabled")).toBe(true);
  });

  it("lets the user try again after the server refuses, because nothing was created", async () => {
    render(<ReorderForm />);
    sendResult(ok(suggestion));
    hostApp().callServerTool.mockResolvedValueOnce(failed("Product HAMMER-16OZ is archived."));
    create();
    await waitFor(() => expect(document.body.textContent).toContain("archived"));
    hostApp().callServerTool.mockResolvedValueOnce(ok(draft));
    create();
    await waitFor(() => expect(document.body.textContent).toContain("Draft PO-1003 created"));
    expect(hostApp().callServerTool).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry blindly when the host never answered", async () => {
    render(<ReorderForm />);
    sendResult(ok(suggestion));
    hostApp().callServerTool.mockRejectedValue(new Error("timeout"));
    create();
    await waitFor(() => expect(document.body.textContent).toContain("didn't confirm whether the draft was created"));
    expect(screen.queryByRole("button", { name: "Create draft PO" })).toBeNull();
  });

  it("says when nothing needs ordering", () => {
    render(<ReorderForm />);
    sendResult(ok({ suppliers: [], without_supplier: [] }));
    expect(document.body.textContent).toContain("Nothing needs ordering");
  });
});
