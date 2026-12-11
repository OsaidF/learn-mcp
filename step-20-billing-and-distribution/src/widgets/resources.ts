import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by npm run build:widgets (scripts/build-widgets.ts), which npm run dev,
// npm test and npm run deploy run first. If this import fails, build them.
import orderFormHtml from "../../widgets/dist/order-form.html";
import ordersTableHtml from "../../widgets/dist/orders-table.html";
import salesChartHtml from "../../widgets/dist/sales-chart.html";
import taskStatusHtml from "../../widgets/dist/task-status.html";
// Step 19's widgets. Keep them AFTER the four above: with a new widget first
// in this list, the Workers test runner (@cloudflare/vitest-pool-workers)
// resolved it two folders too high and every test failed with "Module not
// found". Wrangler's own bundler doesn't mind the order.
import dashboardHtml from "../../widgets/dist/dashboard.html";
import dataTableHtml from "../../widgets/dist/data-table.html";
import draftOrderHtml from "../../widgets/dist/draft-order.html";
import importProgressHtml from "../../widgets/dist/import-progress.html";
// Step 20.
import planUsageHtml from "../../widgets/dist/plan-usage.html";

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

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    kind: "table" as WidgetKind,
    description:
      "Table widget: individual orders (number, date, customer, items, total), sortable, with more pages on request and an " +
      "Ask button per order. Shown by list_orders. Choose it when the user wants to see or check specific orders. For " +
      "totals, trends or rankings choose the sales chart (get_sales_summary) instead.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    kind: "chart" as WidgetKind,
    description:
      "Chart widget: the period's revenue, orders and units on top, then revenue as columns by month (change over time) " +
      "or ranked bars by product or customer (who or what sold best); the user can switch between them, and see the same " +
      "numbers as a table. Shown by get_sales_summary. Choose it for how much, trends and best sellers or customers. For " +
      "the orders themselves choose the orders table (list_orders).",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    kind: "form" as WidgetKind,
    description:
      "Form widget: a new order (customer, date, products and quantities) with a live total, which the user checks and " +
      "saves themselves; saving calls create_order. Shown by open_order_form. Choose it when the user wants to enter or " +
      "review an order before it is saved. Nothing is saved until the user presses Create order.",
    html: orderFormHtml,
  },
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Report status",
    kind: "report" as WidgetKind,
    description:
      "Report widget: follows a sales report while the Workflow builds it (status and a progress bar), then shows the " +
      "finished report: totals as KPI cards, revenue by month, top products and top customers. Shown by " +
      "generate_sales_report. Choose it for a year-end or multi-month report the user wants to keep and have approved. For " +
      "a quick look at sales choose the sales chart (get_sales_summary) instead.",
    html: taskStatusHtml,
  },
  // Step 19: the dashboard, and widgets for the tools that answered in text only.
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Sales dashboard",
    kind: "kpi" as WidgetKind,
    description:
      "Dashboard widget: several panels as one screen (KPI cards with changes, a monthly trend, a dashed forecast, top " +
      "products and customers, large orders, progress against the monthly target), in the order the model chose. Shown by " +
      "show_sales_dashboard. Choose it for broad questions: how a period went, a forecast, a review, being on track. For a " +
      "single ranking or trend choose the sales chart (get_sales_summary) instead.",
    html: dashboardHtml,
  },
  dataTable: {
    uri: "ui://stockroom/data-table.html",
    name: "Answer table",
    kind: "table" as WidgetKind,
    description:
      "Table widget: the answer to one of the fixed sales questions (revenue by city or category, slow sellers, customers " +
      "who stopped ordering, repeat customers, price changes, average order), sortable, with inline bars for revenue. " +
      "Shown by answer_business_question. For revenue by month, top products or top customers choose the sales chart " +
      "(get_sales_summary) instead.",
    html: dataTableHtml,
  },
  importProgress: {
    uri: "ui://stockroom/import-progress.html",
    name: "Import progress",
    kind: "report" as WidgetKind,
    description:
      "Report widget: a bulk CSV import's progress (lines imported and failed, batches done) and its failed lines with the " +
      "reason for each, refreshing itself while the import runs. Shown by get_import_status. Choose it when the user asks " +
      "how an import is going.",
    html: importProgressHtml,
  },
  draftOrder: {
    uri: "ui://stockroom/draft-order.html",
    name: "Draft order",
    kind: "form" as WidgetKind,
    description:
      "Form widget: the user's draft order (customer, date, products and quantities) to check before it is sent. Its " +
      "buttons ask in the chat to submit or discard it, so submit_draft still asks the user to confirm. Shown by " +
      "view_draft. For a new order entered from scratch choose the order form (open_order_form) instead.",
    html: draftOrderHtml,
  },
  // Step 20: the company's plan and this month's usage. No checkout inside (book lesson 20.15).
  planUsage: {
    uri: "ui://stockroom/plan-usage.html",
    name: "Plan and usage",
    kind: "kpi" as WidgetKind,
    description:
      "KPI widget: the company's plan (Free, Pro or Team) and one bar per monthly allowance (tool calls, searches, sales " +
      "reports, imported order rows) with what is left and when it resets, plus a button that opens the public plans page " +
      "outside the chat. Shown by get_my_plan. Choose it when the user asks about their plan, limits or usage. It has no " +
      "checkout: an admin changes the plan with change_plan, on Stripe's page.",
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
