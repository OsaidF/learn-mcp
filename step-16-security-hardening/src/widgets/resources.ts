import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by npm run build:widgets (scripts/build-widgets.ts), which npm run dev,
// npm test and npm run deploy run first. If this import fails, build them.
import orderFormHtml from "../../widgets/dist/order-form.html";
import ordersTableHtml from "../../widgets/dist/orders-table.html";
import salesChartHtml from "../../widgets/dist/sales-chart.html";
import taskStatusHtml from "../../widgets/dist/task-status.html";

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
export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description: "Orders table: the individual orders list_orders returns, sortable, with more pages on request.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description: "Sales chart: get_sales_summary's totals over time (by month) or ranked (by product or customer), switchable.",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description: "Order form: opened by open_order_form; the user checks the order and saves it, which calls create_order.",
    html: orderFormHtml,
  },
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Report status",
    description: "Report status: follows a sales report from generate_sales_report while it is built, then shows the finished report.",
    html: taskStatusHtml,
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
