import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AnswerOutput } from "../../src/schemas/answer";
import { ok, sendResult } from "../test/fake-host";
import { DataTableWidget } from "./DataTableWidget";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const byCity: AnswerOutput = {
  question: "revenue_by_city",
  title: "Revenue by customer city",
  period: { startDate: null, endDate: null },
  columns: ["city", "customers", "orders", "revenue"],
  rows: [
    { city: "Karachi", customers: 3, orders: 12, revenue: 1234.5 },
    { city: "Lahore", customers: 1, orders: 2, revenue: 80 },
  ],
};

describe("answer table widget (answer_business_question)", () => {
  it("shows the question's title and a column per field, formatted by kind", () => {
    render(<DataTableWidget />);
    sendResult(ok(byCity));
    expect(screen.getByRole("heading", { name: "Revenue by customer city" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /City/ })).toBeTruthy();
    expect(document.body.textContent).toContain("1,234.50"); // money: two decimals
    expect(document.body.textContent).toContain("all time");
  });

  it("says when there is nothing in the period", () => {
    render(<DataTableWidget />);
    sendResult(ok({ ...byCity, rows: [] }));
    expect(document.body.textContent).toMatch(/no sales recorded/i);
  });
});
