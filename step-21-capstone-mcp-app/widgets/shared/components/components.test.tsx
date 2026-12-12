import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChartTable, DataTable, KpiCards, ProgressBar, RankedBars, Report } from ".";

// The widget library on its own, without a host: each part shows what it is
// given, the same way, and never turns stored text into page code.

afterEach(cleanup);

type Row = { name: string; revenue: number; day: string };
const rows: Row[] = [
  { name: "Beta", revenue: 50, day: "2026-03-02" },
  { name: "Alpha", revenue: 200, day: "2026-03-01" },
];

describe("KpiCards", () => {
  it("shows each value with its change in words, not only colour", () => {
    render(
      <KpiCards
        label="Sales totals"
        items={[
          { label: "Revenue", value: 1234.5, format: "money", change: 0.12, changeLabel: "vs Q3" },
          { label: "Orders", value: 40, format: "count", change: -0.05 },
          { label: "Units", value: null, format: "count" },
        ]}
      />,
    );
    const cards = screen.getByLabelText("Sales totals");
    expect(cards.textContent).toContain("1,234.50");
    expect(cards.textContent).toContain("▲ 12% vs Q3");
    expect(cards.textContent).toContain("▼ 5%");
    expect(cards.textContent).toContain("—"); // a missing value is a dash, not 0
  });
});

describe("DataTable", () => {
  const columns = [
    { key: "name", label: "Name" },
    { key: "revenue", label: "Revenue", format: "money" as const },
    { key: "day", label: "Day", format: "date" as const },
  ];

  it("keeps the server's order until the user sorts, then sorts by the column", () => {
    render(<DataTable columns={columns} rows={rows} rowKey={(r) => r.name} caption="Sales" />);
    const names = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0]!.textContent);
    expect(names()).toEqual(["Beta", "Alpha"]);

    fireEvent.click(screen.getByRole("button", { name: /Revenue/ }));
    expect(names()).toEqual(["Alpha", "Beta"]); // numbers sort highest first on the first click
    expect(screen.getByRole("columnheader", { name: /Revenue/ }).getAttribute("aria-sort")).toBe("descending");

    fireEvent.click(screen.getByRole("button", { name: /Name/ }));
    expect(names()).toEqual(["Alpha", "Beta"]); // text sorts A to Z
  });

  it("shows stored text as text, never as HTML", () => {
    render(<DataTable columns={columns} rows={[{ name: "<img src=x onerror=alert(1)>", revenue: 1, day: "2026-01-01" }]} rowKey={(r) => r.name} caption="Sales" />);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
  });

  it("shows the empty message instead of an empty table", () => {
    render(<DataTable<Row> columns={columns} rows={[]} rowKey={(r) => r.name} caption="Sales" empty={<p>Nothing yet.</p>} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("Nothing yet.")).toBeTruthy();
  });

  it("gives each row's action a name that says which row", () => {
    const asked: string[] = [];
    render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.name}
        caption="Sales"
        rowAction={{ text: "Ask", label: (r) => `Ask about ${r.name}`, onClick: (r) => asked.push(r.name) }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Ask about Alpha" }));
    expect(asked).toEqual(["Alpha"]);
  });
});

describe("charts", () => {
  it("ranks bars and labels the rest as added up, with no bar", () => {
    render(
      <RankedBars
        label="Revenue by product"
        points={[
          { key: "a", label: "Alpha", value: 200 },
          { key: "rest", label: "3 other products", value: 500, rest: true },
        ]}
      />,
    );
    expect(screen.getByLabelText("Revenue by product, highest first").textContent).toContain("together, not listed");
    expect(document.querySelectorAll(".sr-ranked-bar")).toHaveLength(1);
  });

  it("marks projected points as projected in the table view", () => {
    render(
      <ChartTable
        label="Revenue by month"
        groupLabel="Month"
        points={[
          { key: "2026-11", label: "November 2026", value: 100 },
          { key: "2026-12", label: "December 2026", value: 120, projected: true },
        ]}
      />,
    );
    expect(screen.getByText("December 2026 (projected)")).toBeTruthy();
    expect(screen.queryByText("November 2026 (projected)")).toBeNull();
  });
});

describe("Report and ProgressBar", () => {
  it("shows the status in words and the progress as a number", () => {
    render(
      <Report title="Sales report, 2026" status="Building">
        <ProgressBar percent={49.6} label="Report progress" caption="Page 2 of 4" />
      </Report>,
    );
    expect(screen.getByRole("heading", { name: "Sales report, 2026" })).toBeTruthy();
    expect(document.body.textContent).toContain("Building");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
  });

  it("leaves the value out while the size is unknown", () => {
    render(<ProgressBar percent={null} label="Import progress" />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
  });
});
