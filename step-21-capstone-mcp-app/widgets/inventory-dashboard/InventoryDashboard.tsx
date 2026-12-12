import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { DashboardOutput, type DashboardPeriod } from "../../src/schemas/inventory";
import { PO_FORMAT, SKU_FORMAT, askInChat } from "../shared/ask";
import { DataTable, type Kpi, KpiCards, Panel, ReportColumns, SectionTitle, Segmented, StatusMessage, ToolResultGate } from "../shared/components";
import { errorText, formatDay } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// The KPI dashboard: get_inventory_dashboard's overview in one screen.
// Headline numbers, then what needs attention (the lowest items, the late
// orders) and the latest alerts.
//
// The 7 / 30 / 90-day switch calls get_inventory_dashboard again through the
// host (app.callServerTool), as the signed-in user, so the server checks the
// role on every change of period. Row buttons put a fixed request into the
// chat (shared/ask.ts) to open the product or order.

type LowItem = DashboardOutput["low_items"][number];
type LateOrder = DashboardOutput["late_orders"][number];

const PERIODS: { value: DashboardPeriod; label: string }[] = [
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
];
const ALERT_TITLES: Record<string, string> = { "stock.low": "Low stock", "po.approved": "Approved", "delivery.received": "Delivered" };

export function InventoryDashboard() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom inventory dashboard", output: DashboardOutput });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading the overview…">
      {(data, received) => <Dashboard key={received} app={app} first={data} />}
    </ToolResultGate>
  );
}

function Dashboard({ app, first }: { app: App | null; first: DashboardOutput }) {
  const [data, setData] = useState(first);
  const [loading, setLoading] = useState<DashboardPeriod | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function choose(period: DashboardPeriod) {
    if (!app) return;
    setLoading(period);
    setError(null);
    try {
      const result = await app.callServerTool({ name: "get_inventory_dashboard", arguments: { period } });
      if (result.isError) throw new Error(errorText(result, "The overview couldn't be loaded."));
      const next = DashboardOutput.safeParse(result.structuredContent);
      if (!next.success) throw new Error("The overview arrived in an unexpected shape.");
      setData(next.data);
      void app.updateModelContext({ content: [{ type: "text", text: `The user switched the inventory dashboard to the last ${period}.` }] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The overview couldn't be loaded.");
    } finally {
      setLoading(null);
    }
  }

  const k = data.kpis;
  const money = data.currency ? ` ${data.currency}` : "";
  const label = PERIODS.find((p) => p.value === data.period)?.label ?? data.period;
  const kpis: Kpi[] = [
    { label: "Stock value", value: k.stock_value, format: "money", hint: `at cost${money}` },
    { label: "Items low", value: k.items_low, format: "count", hint: "at or below reorder point" },
    { label: "Open orders", value: k.open_po_value, format: "money", hint: `${k.open_pos} order${k.open_pos === 1 ? "" : "s"} still to arrive${money}` },
    { label: "Late deliveries", value: k.late_deliveries, format: "count" },
    { label: "Units sold", value: k.units_sold, format: "count", hint: `last ${label}` },
    { label: "Units received", value: k.units_received, format: "count", hint: `last ${label}` },
  ];

  return (
    <Panel
      title="Inventory overview"
      subtitle="Stock and open orders as of now; sold and received over the chosen period"
      actions={<Segmented label="Period" options={PERIODS} value={data.period} onChange={(p) => void choose(p)} disabled={!app || loading !== null} busy={loading} />}
      live
    >
      {error ? (
        <StatusMessage kind="error" inline>
          {error}
        </StatusMessage>
      ) : null}
      <KpiCards items={kpis} label="Inventory totals" />
      <ReportColumns>
        <div>
          <SectionTitle>Lowest stock</SectionTitle>
          <DataTable<LowItem>
            caption="Lowest stock"
            compact
            scroll={false}
            rows={data.low_items}
            rowKey={(i) => i.sku}
            columns={[
              { key: "sku", label: "SKU", format: "mono" },
              { key: "name", label: "Product", narrowHidden: true },
              { key: "on_hand", label: "On hand", format: "count" },
              { key: "reorder_point", label: "Reorder at", format: "count" },
            ]}
            rowAction={{ text: "Details", label: (i) => `Details of ${i.sku}`, onClick: (i) => askInChat(app, `Show product ${i.sku}.`, [{ value: i.sku, format: SKU_FORMAT }]) }}
            empty={<p className="sr-muted">Nothing is running low.</p>}
          />
          {data.low_items.length > 0 ? (
            <button type="button" className="sr-button sr-button--small" onClick={() => askInChat(app, "What should we reorder?")} disabled={!app}>
              Suggest reorders…
            </button>
          ) : null}
        </div>
        <div>
          <SectionTitle>Late deliveries</SectionTitle>
          <DataTable<LateOrder>
            caption="Late deliveries"
            compact
            scroll={false}
            rows={data.late_orders}
            rowKey={(o) => o.po_number}
            columns={[
              { key: "po_number", label: "Order", format: "mono" },
              { key: "supplier", label: "Supplier", narrowHidden: true },
              { key: "due_date", label: "Due", format: "date" },
              { key: "days_late", label: "Days late", format: "count" },
            ]}
            rowAction={{ text: "Open", label: (o) => `Open ${o.po_number}`, onClick: (o) => askInChat(app, `Show purchase order ${o.po_number}.`, [{ value: o.po_number, format: PO_FORMAT }]) }}
            empty={<p className="sr-muted">No delivery is late.</p>}
          />
        </div>
      </ReportColumns>
      <SectionTitle>Recent alerts</SectionTitle>
      {data.recent_alerts.length === 0 ? (
        <p className="sr-muted">No alerts in this period.</p>
      ) : (
        <ul className="inv-alerts">
          {data.recent_alerts.map((a, i) => (
            // Summaries hold stored names: React renders them as text.
            <li key={`${a.at}-${i}`}>
              <strong>{ALERT_TITLES[a.name] ?? a.name}</strong> · {formatDay(a.at.slice(0, 10))} · {a.summary}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
