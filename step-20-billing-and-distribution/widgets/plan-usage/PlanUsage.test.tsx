import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GetMyPlanOutput } from "../../src/schemas/plan";
import { hostApp, ok, sendResult } from "../test/fake-host";
import { PlanUsage } from "./PlanUsage";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const pro: GetMyPlanOutput = {
  plan: "pro",
  planName: "Pro",
  status: "active",
  priceUsdPerMonth: 29,
  month: "2026-12",
  resetsAt: "2027-01-01T00:00:00.000Z",
  usage: {
    calls: { used: 1250, limit: 5000, remaining: 3750 },
    searches: { used: 10, limit: 1000, remaining: 990 },
    reports: { used: 10, limit: 10, remaining: 0 },
    import_rows: { used: 0, limit: 10000, remaining: 10000 },
  },
  members: 10,
  paidUntil: "2027-01-05T12:00:00.000Z",
  plansPage: "https://learn-mcp.example/plans",
};

describe("plan and usage widget (get_my_plan)", () => {
  it("shows the plan and one bar per allowance, from the server's numbers", () => {
    render(<PlanUsage />);
    sendResult(ok(pro));
    expect(document.body.textContent).toContain("Pro plan · $29/month");
    const bars = screen.getAllByRole("progressbar");
    expect(bars).toHaveLength(4);
    expect(bars[0]!.getAttribute("aria-valuenow")).toBe("25");
    expect(bars[2]!.getAttribute("aria-valuenow")).toBe("100");
    expect(document.body.textContent).toContain("1,250 of 5,000 used · 3,750 left");
  });

  it("says what Free doesn't include instead of an empty bar", () => {
    render(<PlanUsage />);
    sendResult(ok({ ...pro, plan: "free", planName: "Free", priceUsdPerMonth: 0, paidUntil: null, usage: { ...pro.usage, import_rows: { used: 0, limit: 0, remaining: 0 } } }));
    expect(document.body.textContent).toContain("Imported order rows: not included in the Free plan.");
    expect(screen.getAllByRole("progressbar")).toHaveLength(3);
  });

  it("has no checkout: its one button asks the host to open the plans page outside the chat", async () => {
    render(<PlanUsage />);
    sendResult(ok(pro));
    expect(document.querySelector("form, input")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "See the plans" }));
    await waitFor(() => expect(hostApp().openLink).toHaveBeenCalledWith({ url: "https://learn-mcp.example/plans" }));
    expect(hostApp().callServerTool).not.toHaveBeenCalled();
  });

  it("shows the server's refusal text when the call was refused", () => {
    render(<PlanUsage />);
    sendResult({ isError: true, content: [{ type: "text", text: "Plan limit reached: see http://localhost:8787/plans" }] });
    expect(document.body.textContent).toContain("Plan limit reached");
  });
});
