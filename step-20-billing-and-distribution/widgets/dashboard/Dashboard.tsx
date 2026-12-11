import type { ReactNode } from "react";
import { DashboardArgs, DashboardOutput, type DashboardPanel } from "../../src/schemas/dashboard";
import type { OrderSummary } from "../../src/schemas/orders";
import {
  type ChartPoint,
  ChartTable,
  ColumnChart,
  DataTable,
  type Kpi,
  KpiCards,
  Panel,
  ProgressBar,
  RankedBars,
  SectionTitle,
  ToolResultGate,
} from "../shared/components";
import { describePeriod, formatCount, formatMoney, formatPercent, longMonth, shortMonth } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import "./Dashboard.css";

// The sales dashboard (step 19): shows show_sales_dashboard's panels, in the
// order the model chose them, each built from the shared widget library. The
// model picks the panels; it never writes this screen. Every number arrives
// in the tool result, read from the caller's own company, so the widget makes
// no calls of its own.

export function Dashboard() {
  const { connectError, state } = useToolResult({ name: "Stockroom sales dashboard", output: DashboardOutput, input: DashboardArgs });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading the dashboard…">
      {(data, received) => <Screen key={received} data={data} />}
    </ToolResultGate>
  );
}

function Screen({ data }: { data: DashboardOutput }) {
  const period = describePeriod(data.period.startDate, data.period.endDate);
  const compared = data.comparison
    ? ` · compared with ${describePeriod(data.comparison.startDate, data.comparison.endDate)}`
    : "";
  const currency = data.currency ? ` · amounts in ${data.currency}` : "";
  return (
    <Panel title="Sales dashboard" subtitle={`${period}${compared}${currency}`}>
      <div className="dash-grid">
        {data.panels.map((panel) => (
          <section key={panel.kind} className={`dash-section dash-${panel.kind}`}>
            {render(panel, data)}
          </section>
        ))}
      </div>
    </Panel>
  );
}

function render(panel: DashboardPanel, data: DashboardOutput): ReactNode {
  switch (panel.kind) {
    case "kpis":
      return <Kpis panel={panel} against={data.comparison?.kind} />;
    case "trend":
      return <Trend panel={panel} />;
    case "forecast":
      return <Forecast panel={panel} />;
    case "top_products":
    case "top_customers":
      return <Top panel={panel} />;
    case "large_orders":
      return <LargeOrders panel={panel} />;
    case "target_progress":
      return <Target panel={panel} />;
  }
}

const KPI_LABEL = { revenue: "Revenue", orders: "Orders", units: "Units", average_order: "Average order" } as const;

function Kpis({ panel, against }: { panel: Extract<DashboardPanel, { kind: "kpis" }>; against?: string }) {
  const changeLabel = against === "previous_year" ? "vs last year" : against === "previous_period" ? "vs previous period" : undefined;
  const items: Kpi[] = panel.items.map((item) => ({
    label: KPI_LABEL[item.key],
    value: item.value,
    format: item.key === "revenue" || item.key === "average_order" ? "money" : "count",
    change: item.change,
    changeLabel,
  }));
  return <KpiCards label="Sales totals" items={items} />;
}

function Trend({ panel }: { panel: Extract<DashboardPanel, { kind: "trend" }> }) {
  const points: ChartPoint[] = panel.points.map((p) => ({
    key: p.month,
    label: longMonth(p.month),
    axisLabel: shortMonth(p.month),
    value: p.revenue,
    detail: `${formatCount(p.orders)} orders`,
  }));
  return (
    <>
      <SectionTitle>Revenue by month</SectionTitle>
      {points.length === 0 ? (
        <p className="sr-muted">No sales in this period.</p>
      ) : (
        <>
          <ColumnChart points={points} label="Revenue by month" />
          <ChartTable points={points} label="Revenue by month" groupLabel="Month" />
        </>
      )}
    </>
  );
}

function Forecast({ panel }: { panel: Extract<DashboardPanel, { kind: "forecast" }> }) {
  if (panel.unavailable) {
    return (
      <>
        <SectionTitle>Forecast</SectionTitle>
        <p className="sr-muted">{panel.unavailable}</p>
      </>
    );
  }
  const points: ChartPoint[] = [
    ...panel.history.map((m) => ({ key: m.month, label: longMonth(m.month), axisLabel: shortMonth(m.month), value: m.revenue })),
    ...panel.projection.map((m) => ({ key: m.month, label: longMonth(m.month), axisLabel: shortMonth(m.month), value: m.revenue, projected: true })),
  ];
  const next = panel.projection.reduce((sum, m) => sum + m.revenue, 0);
  return (
    <>
      <SectionTitle>Forecast: the next {panel.projection.length} months, projected</SectionTitle>
      <KpiCards label="Projection" items={[{ label: `Projected, next ${panel.projection.length} months`, value: next, format: "money", hint: "on the recent trend" }]} />
      <ColumnChart points={points} label="Revenue by month with projection" />
      <p className="sr-muted">{panel.method}</p>
      <ChartTable points={points} label="Revenue by month with projection" groupLabel="Month" />
    </>
  );
}

function Top({ panel }: { panel: Extract<DashboardPanel, { kind: "top_products" | "top_customers" }> }) {
  const what = panel.kind === "top_products" ? "products" : "customers";
  const points: ChartPoint[] = panel.rows.map((r) => ({
    key: r.name,
    label: r.name,
    value: r.revenue,
    detail: `${formatCount(r.orders)} orders · ${formatCount(r.units)} units`,
  }));
  if (panel.not_shown.groups > 0) {
    points.push({ key: "__rest", label: `${formatCount(panel.not_shown.groups)} other ${what}`, value: panel.not_shown.revenue, rest: true });
  }
  return (
    <>
      <SectionTitle>Top {what}</SectionTitle>
      {panel.rows.length === 0 ? <p className="sr-muted">None in this period.</p> : <RankedBars points={points} label={`Top ${what} by revenue`} />}
    </>
  );
}

const ORDER_COLUMNS = [
  { key: "order_number", label: "Order", format: "mono" as const, firstDirection: "asc" as const },
  { key: "order_date", label: "Date", format: "date" as const },
  { key: "customer", label: "Customer" },
  { key: "total", label: "Total", format: "money" as const },
];

function LargeOrders({ panel }: { panel: Extract<DashboardPanel, { kind: "large_orders" }> }) {
  return (
    <>
      <SectionTitle>Large orders{panel.threshold !== null ? ` (${formatMoney(panel.threshold)} or more)` : ""}</SectionTitle>
      {panel.unavailable ? (
        <p className="sr-muted">{panel.unavailable}</p>
      ) : (
        <>
          <DataTable<OrderSummary>
            columns={ORDER_COLUMNS}
            rows={panel.orders}
            rowKey={(o) => o.order_number}
            caption="Large orders"
            compact
            empty={<p className="sr-muted">No orders reached the threshold in this period.</p>}
          />
          {panel.matching > panel.orders.length && (
            <p className="sr-muted">
              Showing {formatCount(panel.orders.length)} of {formatCount(panel.matching)}. Ask in the chat to see them all.
            </p>
          )}
        </>
      )}
    </>
  );
}

function Target({ panel }: { panel: Extract<DashboardPanel, { kind: "target_progress" }> }) {
  const share = panel.target ? panel.revenue / panel.target : null;
  return (
    <>
      <SectionTitle>Target for {longMonth(panel.month)}</SectionTitle>
      <KpiCards
        label="Progress against the monthly target"
        items={[
          { label: "Revenue so far", value: panel.revenue, format: "money", hint: `${formatCount(panel.orders)} orders` },
          { label: "Monthly target", value: panel.target, format: "money" },
          ...(panel.projected_month_end !== null
            ? [{ label: "At this pace", value: panel.projected_month_end, format: "money" as const, hint: "by the month's end" }]
            : []),
        ]}
      />
      {panel.unavailable ? (
        <p className="sr-muted">{panel.unavailable}</p>
      ) : (
        <ProgressBar
          percent={share !== null ? share * 100 : null}
          label="Share of the monthly target reached"
          caption={`${share !== null ? formatPercent(share) : "—"} of the target · day ${panel.days_elapsed} of ${panel.days_in_month}`}
        />
      )}
    </>
  );
}
