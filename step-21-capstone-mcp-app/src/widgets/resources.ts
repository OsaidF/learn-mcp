import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by npm run build:widgets (scripts/build-widgets.ts), which npm run dev,
// npm test and npm run deploy run first. If this import fails, build them.
import importProgressHtml from "../../widgets/dist/import-progress.html";
import inventoryDashboardHtml from "../../widgets/dist/inventory-dashboard.html";
import planUsageHtml from "../../widgets/dist/plan-usage.html";
import poCardHtml from "../../widgets/dist/po-card.html";
import reorderFormHtml from "../../widgets/dist/reorder-form.html";
import stockTableHtml from "../../widgets/dist/stock-table.html";

// The widgets this server offers, as MCP Apps UI resources (ui://).
//
// A tool shows a widget by naming its URI in _meta.ui.resourceUri; the host
// (Claude, ChatGPT, ...) reads the resource, renders the HTML in a sandboxed
// iframe and passes it the tool's result. The MIME type
// text/html;profile=mcp-app (RESOURCE_MIME_TYPE) is what tells the host this
// is an app to run, not a page to show as text.
//
// Each widget's HTML is static: the same file for every company and user,
// built once at deploy time and holding no data. Company data reaches a widget
// only through tool results, and every tool call runs under the caller's
// verified company (getTenant + forTenant), so serving these files to anyone
// signed in leaks nothing.
//
// Every widget is built from the same small library (widgets/shared/components:
// KPI cards, table, chart, form, report), so `kind` names the library part it
// is mostly made of. Each description follows one pattern, written for the
// model: what the user sees, which tool shows it, when to choose it, and which
// widget to choose instead. The model picks a widget by picking its tool, so
// these sentences match that tool's own description.
export type WidgetKind = "kpi" | "table" | "chart" | "form" | "report";

// The four inventory screens, one per kind of intent (NOTES.md, "Widgets"):
//
//   "show me / find / what's low"      -> stock table      (list_stock, list_purchase_orders)
//   "what should we order? order it"   -> reorder form     (suggest_reorders)
//   "this order: show, submit, approve, receive" -> PO card (the purchase-order tools)
//   "how are we doing? overview"       -> KPI dashboard    (get_inventory_dashboard)
//
// The descriptions repeat that split, and each tool's description says which
// screen it shows and which tool to pick instead, so the model can choose the
// screen from what the user means, not from the words they happen to use.
export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom/stock-table.html",
    name: "Stock table",
    kind: "table" as WidgetKind,
    description:
      "Table widget: rows of products (SKU, name, on hand, reorder point, on order, a LOW badge) or rows of purchase " +
      "orders (number, supplier, status, total), sortable and paged, with a button per row to open it. Shown by " +
      "list_stock and list_purchase_orders. Choose it when the user wants to look through, find or count things: 'what's " +
      "running low?', 'how many hammers do we have?', 'which orders are waiting for approval?'. Choose the reorder form " +
      "to decide what to order, and the PO card for one order.",
    html: stockTableHtml,
  },
  reorderForm: {
    uri: "ui://stockroom/reorder-form.html",
    name: "Reorder form",
    kind: "form" as WidgetKind,
    description:
      "Form widget: suggested reorder lines grouped by supplier, with editable quantities and a 'Create draft PO' button " +
      "per supplier that creates a draft purchase order (nothing is spent until a manager approves it). Shown by " +
      "suggest_reorders. Choose it when the user wants to decide or start what to buy: 'what should we reorder?', 'top " +
      "up the low stock', 'make the orders for next week'. Choose the stock table just to see what is low.",
    html: reorderFormHtml,
  },
  poCard: {
    uri: "ui://stockroom/po-card.html",
    name: "Purchase order card",
    kind: "report" as WidgetKind,
    description:
      "Card widget for ONE purchase order: header, status timeline (draft, submitted, approved, received), lines with " +
      "quantities ordered and received, total, and only the actions the user's role allows now (submit, record a " +
      "delivery; approve and cancel go through a confirmation in the chat). Shown by get_purchase_order and by " +
      "create_, submit_, approve_, cancel_ and receive_purchase_order. Choose it whenever the user talks about one " +
      "order: 'show PO-1042', 'approve it', 'the delivery for PO-1001 arrived'. Choose the stock table for many orders.",
    html: poCardHtml,
  },
  inventoryDashboard: {
    uri: "ui://stockroom/inventory-dashboard.html",
    name: "Inventory dashboard",
    kind: "kpi" as WidgetKind,
    description:
      "KPI dashboard widget: headline numbers (stock value, items low, open PO value, late deliveries, units sold and " +
      "received) with a 7/30/90-day switch, plus the lowest items, late orders and recent alerts. Shown by " +
      "get_inventory_dashboard (managers and the owner). Choose it for overview questions: 'how are we doing?', 'what " +
      "needs my attention?'. Choose the stock table or a PO card for details.",
    html: inventoryDashboardHtml,
  },
  // The Queues extra: a CSV import running in the background.
  importProgress: {
    uri: "ui://stockroom/import-progress.html",
    name: "Import progress",
    kind: "report" as WidgetKind,
    description:
      "Report widget for CSV imports (price lists, stock counts): status, a progress bar by batch, rows imported and " +
      "failed, and the failed rows with the reason for each, refreshing itself while the import runs. Shown by " +
      "start_import and get_import_status. Choose it when the user imports a file or asks how an import went.",
    html: importProgressHtml,
  },
  // Step 20: the company's plan and this month's usage. No checkout inside (book lesson 20.15).
  planUsage: {
    uri: "ui://stockroom/plan-usage.html",
    name: "Plan and usage",
    kind: "kpi" as WidgetKind,
    description:
      "KPI widget: the company's plan (Free, Pro or Team) and one bar per monthly allowance (tool calls, imported rows) " +
      "with what is left and when it resets, plus a button that opens the public plans page outside the chat. Shown by " +
      "get_my_plan. Choose it when the user asks about their plan, limits or usage. It has no checkout: the owner changes " +
      "the plan with change_plan, on Stripe's page.",
    html: planUsageHtml,
  },
} as const;

export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        mimeType: RESOURCE_MIME_TYPE,
        _meta: {
          ui: {
            // No csp entry: the widget loads nothing from outside (everything
            // is inlined), so the host's default block-all policy is right.
            // Let the host draw its usual card border around the widget.
            prefersBorder: true,
          },
        },
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
