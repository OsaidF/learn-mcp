import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportReport } from "../../src/schemas/imports";
import { hostApp, ok, sendResult } from "../test/fake-host";
import { ImportProgress } from "./ImportProgress";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const running: ImportReport = {
  import_id: "4f1c2a9e-0000-4000-8000-000000000001",
  kind: "stock_count",
  file_name: "count-december.csv",
  status: "running",
  finished: false,
  reason: null,
  rows_total: 100,
  rows_imported: 40,
  rows_failed: 2,
  batches_done: 1,
  batches_total: 2,
  created_at: "2026-12-11T10:00:00Z",
  finished_at: null,
  failures: [{ row: 7, reason: "No product GIZMO-1. Add it with upsert_product first." }],
  failure_reasons: [],
};

describe("import progress widget (start_import, get_import_status)", () => {
  it("shows progress and the failed lines", () => {
    render(<ImportProgress />);
    sendResult(ok({ imports: [running] }));
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
    expect(document.body.textContent).toContain("No product GIZMO-1. Add it with upsert_product first.");
  });

  it("follows a running import with get_import_status for the same import, and stops once it's finished", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ImportProgress />);
    hostApp().callServerTool.mockResolvedValue(ok({ imports: [{ ...running, status: "done_with_errors", finished: true, rows_imported: 98, batches_done: 2 }] }));
    sendResult(ok({ imports: [running] }));

    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => expect(document.body.textContent).toContain("Done, with failed rows"));
    expect(hostApp().callServerTool).toHaveBeenCalledWith({ name: "get_import_status", arguments: { import_id: running.import_id } });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(hostApp().callServerTool).toHaveBeenCalledTimes(1);
  });

  it("doesn't poll a finished import", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ImportProgress />);
    sendResult(ok({ imports: [{ ...running, status: "done", finished: true }] }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hostApp().callServerTool).not.toHaveBeenCalled();
  });

  it("starts from start_import's answer and follows the new import", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ImportProgress />);
    hostApp().callServerTool.mockResolvedValue(ok({ imports: [{ ...running, status: "done", finished: true, rows_imported: 100, rows_failed: 0, failures: [] }] }));
    sendResult(ok({ import_id: running.import_id, kind: "stock_count", rows: 100, batches: 2, status: "queued" }));
    expect(document.body.textContent).toContain("Stock count import");
    expect(document.body.textContent).toContain("Queued");
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => expect(document.body.textContent).toContain("Done"));
    expect(hostApp().callServerTool).toHaveBeenCalledWith({ name: "get_import_status", arguments: { import_id: running.import_id } });
  });
});
