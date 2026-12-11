import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportState } from "../../src/schemas/sales-report";
import { failed, hostApp, ok, sendResult } from "../test/fake-host";
import { TaskStatus } from "./TaskStatus";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const report = (overrides: Partial<ReportState> = {}): ReportState => ({
  report_id: "rep_1",
  year: 2026,
  from_month: "2026-01",
  to_month: "2026-12",
  status: "running",
  finished: false,
  started_by_you: true,
  current_step: "read-orders-page-2",
  pages_done: 2,
  pages_total: 4,
  orders_total: 400,
  run_status: "running",
  reason: null,
  error: null,
  created_at: "2026-12-10T10:00:00Z",
  updated_at: "2026-12-10T10:01:00Z",
  finished_at: null,
  published_at: null,
  summary: null,
  ...overrides,
});

describe("task status widget (generate_sales_report)", () => {
  it("asks for confirmation when the report is large, without starting anything", () => {
    render(<TaskStatus />);
    sendResult(ok({ needs_confirmation: true, months: 12, orders: 5000 }));
    expect(document.body.textContent).toContain("Confirm in the chat");
    expect(hostApp().callServerTool).not.toHaveBeenCalled();
  });

  it("follows the report with get_report_status and shows its progress", async () => {
    render(<TaskStatus />);
    hostApp().callServerTool.mockResolvedValue(ok({ reports: [report()] }));
    sendResult(ok({ report_id: "rep_1" }));

    await waitFor(() => expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50"));
    expect(hostApp().callServerTool).toHaveBeenCalledWith({ name: "get_report_status", arguments: { report_id: "rep_1" } });
    expect(document.body.textContent).toContain("Sales report, 2026");
  });

  it("stops checking once the report is settled", async () => {
    render(<TaskStatus />);
    hostApp().callServerTool.mockResolvedValue(ok({ reports: [report({ status: "published", finished: true })] }));
    sendResult(ok({ report_id: "rep_1" }));

    await waitFor(() => expect(document.body.textContent).toContain("Published"));
    expect(hostApp().callServerTool).toHaveBeenCalledTimes(1);
  });

  it("shows the tool's own error", () => {
    render(<TaskStatus />);
    sendResult(failed("Only members of this company can start a report."));
    expect(screen.getByRole("alert").textContent).toContain("Only members");
  });
});
