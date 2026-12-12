import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inventoryDashboard } from "../db/dashboard";
import { forTenant } from "../db/tenant";
import { DashboardOutput, DashboardPeriod } from "../schemas/inventory";
import { getTenant, hasRole } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { loadSettings } from "./company-settings";
import { roleRequired, withStorageErrors } from "./errors";

// The KPI dashboard: the one screen for "how are we doing?". Managers and the
// owner only (NOTES.md), because it shows the value of the company's stock
// and open spending.

export function registerInventoryDashboard(server: McpServer): void {
  server.registerTool(
    "get_inventory_dashboard",
    {
      title: "Inventory dashboard (manager)",
      description:
        "Shows the KPI DASHBOARD: an overview of the whole business in one screen. Headline numbers (stock value, items " +
        "below reorder point, value of open purchase orders, late deliveries, units sold and received in the period), the " +
        "lowest items, the late orders and the latest alerts. Pick it for overview questions about how things stand or " +
        "went: 'how are we doing?', 'give me the overview', 'what needs my attention this week?', 'how much stock are we " +
        "holding?'. Not for a list of products (list_stock), what to order (suggest_reorders) or one order " +
        "(get_purchase_order). Managers and the owner only; staff get a permission error, so for staff use list_stock " +
        "with low_only and list_purchase_orders instead.",
      inputSchema: z.object({
        period: DashboardPeriod.default("30d").describe("The window for units sold and received: 7d, 30d or 90d. Stock and open orders are always as of now."),
      }),
      outputSchema: DashboardOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.inventoryDashboard.uri } },
    },
    async ({ period }, ctx) => {
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "see the inventory dashboard");
      return withStorageErrors("get_inventory_dashboard", "Try again in a moment.", async () => {
        const currency = (await loadSettings(tenant))?.currency ?? null;
        const numbers = await forTenant(tenant, "read", (tx) => inventoryDashboard(tx, period));
        const output: DashboardOutput = { period, currency, ...numbers };
        const k = output.kpis;
        const money = (value: number) => `${value.toFixed(2)}${currency ? ` ${currency}` : ""}`;
        const text =
          `Inventory overview (sales and receipts over the last ${period}): stock value ${money(k.stock_value)}; ` +
          `${k.items_low} item${k.items_low === 1 ? "" : "s"} at or below reorder point; ${k.open_pos} open purchase order${k.open_pos === 1 ? "" : "s"} ` +
          `worth ${money(k.open_po_value)} still to arrive; ${k.late_deliveries} late deliver${k.late_deliveries === 1 ? "y" : "ies"}; ` +
          `${k.units_sold} units sold and ${k.units_received} received.` +
          (output.low_items.length > 0 ? `\nLowest: ${output.low_items.map((i) => `${i.sku} (${i.on_hand}/${i.reorder_point})`).join(", ")}.` : "") +
          (output.late_orders.length > 0 ? `\nLate: ${output.late_orders.map((o) => `${o.po_number} (${o.days_late} days)`).join(", ")}.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: output };
      });
    },
  );
}
