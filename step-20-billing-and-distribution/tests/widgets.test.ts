import { beforeAll, describe, expect, it } from "vitest";
import { FORM_LIST_LIMIT, OrderFormOutput } from "../src/schemas/order-form";
import { ListOrdersOutput, type OrderSummary } from "../src/schemas/orders";
import { markdownTable } from "../src/tools/table";
import { rpc } from "./mcp";
import { type Connection, connect } from "./oauth";

// The widgets as the host sees them: listed as ui:// resources, served with
// the MCP Apps MIME type, and fully self-contained (the host's sandbox blocks
// anything loaded from elsewhere). Needs no database.

const MCP_APP_MIME = "text/html;profile=mcp-app";
const ORDERS_TABLE = "ui://stockroom/orders-table.html";
const SALES_CHART = "ui://stockroom/sales-chart.html";
const ORDER_FORM = "ui://stockroom/order-form.html";
const TASK_STATUS = "ui://stockroom/task-status.html";
// Step 19: the dashboard, and widgets for tools that answered in text only.
const DASHBOARD = "ui://stockroom/dashboard.html";
const DATA_TABLE = "ui://stockroom/data-table.html";
const IMPORT_PROGRESS = "ui://stockroom/import-progress.html";
const DRAFT_ORDER = "ui://stockroom/draft-order.html";
const PLAN_USAGE = "ui://stockroom/plan-usage.html";
const WIDGET_URIS = [ORDERS_TABLE, SALES_CHART, ORDER_FORM, TASK_STATUS, DASHBOARD, DATA_TABLE, IMPORT_PROGRESS, DRAFT_ORDER];

type Resource = { uri: string; name: string; mimeType?: string };
type ResourceContents = { uri: string; mimeType?: string; text?: string };

let user: Connection;

beforeAll(async () => {
  user = await connect();
});

describe("the widget resources", () => {
  it("are listed as MCP Apps resources", async () => {
    const { result } = await rpc<{ resources: Resource[] }>(user.accessToken, "resources/list", {});
    for (const uri of WIDGET_URIS) {
      const widget = result?.resources.find((r) => r.uri === uri);
      expect(widget, uri).toBeDefined();
      expect(widget?.mimeType, uri).toBe(MCP_APP_MIME);
    }
  });

  it.each(WIDGET_URIS)("serve %s as one self-contained HTML file", async (uri) => {
    const { result } = await rpc<{ contents: ResourceContents[] }>(user.accessToken, "resources/read", { uri });
    const [content] = result?.contents ?? [];
    expect(content?.mimeType).toBe(MCP_APP_MIME);
    const html = content?.text ?? "";
    expect(html).toMatch(/^<!doctype html>/i);
    // The React app and its styles are inlined, not loaded.
    expect(html).toContain("<script");
    expect(html).not.toMatch(/<script[^>]*\bsrc=/i);
    expect(html).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    expect(html).not.toMatch(/<(script|link|img|iframe)\b[^>]*\b(src|href)=["']?(https?:)?\/\//i);
    // Standard MCP Apps only: nothing written for one host.
    expect(html).not.toContain("window.openai");
  });
});

describe("which tools show which widget", () => {
  type Tool = { name: string; _meta?: { ui?: { resourceUri?: string } } };

  it("links each widget to exactly one tool, and create_order to none", async () => {
    const { result } = await rpc<{ tools: Tool[] }>(user.accessToken, "tools/list", {});
    const links = Object.fromEntries(
      (result?.tools ?? []).filter((tool) => tool._meta?.ui?.resourceUri).map((tool) => [tool.name, tool._meta?.ui?.resourceUri]),
    );
    // create_order has no widget: the order form calls it, and plain clients
    // (and the model, after asking the user) call it directly.
    expect(links).toEqual({
      list_orders: ORDERS_TABLE,
      get_sales_summary: SALES_CHART,
      open_order_form: ORDER_FORM,
      generate_sales_report: TASK_STATUS,
      show_sales_dashboard: DASHBOARD,
      answer_business_question: DATA_TABLE,
      get_import_status: IMPORT_PROGRESS,
      view_draft: DRAFT_ORDER,
      get_my_plan: PLAN_USAGE,
    });
  });
});

describe("list_orders and the orders table", () => {
  it("keeps its largest possible result far below the host's limit", () => {
    // Claude truncates a tool result at about 150,000 characters and hands the
    // widget a file pointer instead, which breaks it (build-mcp-app skill,
    // payload budgeting). The worst case for list_orders: a full page of 50,
    // every customer name and item list as long as the database allows. The
    // host receives both the text answer and structuredContent.
    const longest = "W".repeat(100);
    const order: OrderSummary = {
      order_number: "SO-999999",
      order_date: "2026-12-31",
      customer: "C".repeat(200),
      items: `9999 × ${longest}, 9999 × ${longest}, 9999 × ${longest}, +47 more`,
      units: 999_999,
      total: 99_999_999.99,
      note: "N".repeat(500),
    };
    const page = ListOrdersOutput.parse({ orders: Array(50).fill(order), matching: 1_000_000, next_cursor: "x".repeat(500) });
    const text = markdownTable(["order_number", "order_date", "customer", "items", "total", "note"], page.orders);
    const size = text.length + JSON.stringify(page).length;
    expect(size).toBeLessThan(130_000);
  });
});

describe("open_order_form and the order form", () => {
  it("keeps a full form (200 customers, 200 products) far below the host's limit", () => {
    // Long but realistic names: 100 characters, 60-character emails. The text
    // answer repeats the product list for clients that show no widget.
    const customers = Array.from({ length: FORM_LIST_LIMIT }, (_, i) => ({ name: `${"C".repeat(96)}${i}`.slice(0, 100), email: `${"e".repeat(40)}${i}@example-company.test` }));
    const products = Array.from({ length: FORM_LIST_LIMIT }, (_, i) => ({ name: `${"P".repeat(96)}${i}`.slice(0, 100), catalog_price: 99_999.99 }));
    const form = OrderFormOutput.parse({ customers, products, more_customers: true, more_products: true, prefill: {} });
    const text = products.map((p) => `${p.name} (${p.catalog_price})`).join(", ") + " ".repeat(400);
    expect(text.length + JSON.stringify(form).length).toBeLessThan(130_000);
  });
});

describe("the descriptions that steer the model to the right widget", () => {
  // Each tool's description names the tools to use instead for the requests
  // it isn't for, so the model can route: rows -> table, totals -> chart,
  // a new order -> form. Trimming one of these hints fails here. (Whether a
  // model really picks well is checked with real prompts in each client.)
  const handoffs: Record<string, string[]> = {
    list_orders: ["get_sales_summary"],
    get_sales_summary: ["list_orders", "answer_business_question", "show_sales_dashboard"],
    answer_business_question: ["get_sales_summary", "show_sales_dashboard"],
    show_sales_dashboard: ["get_sales_summary", "list_orders"],
    open_order_form: ["create_order"],
    create_order: ["open_order_form"],
  };

  it.each(Object.entries(handoffs))("%s points to %j for what it isn't for", async (name, others) => {
    const { result } = await rpc<{ tools: { name: string; description: string }[] }>(user.accessToken, "tools/list", {});
    const description = result?.tools.find((tool) => tool.name === name)?.description ?? "";
    for (const other of others) expect(description, name).toContain(other);
  });
});
