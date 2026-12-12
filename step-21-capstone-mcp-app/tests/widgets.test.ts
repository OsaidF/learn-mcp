import { beforeAll, describe, expect, it } from "vitest";
import { rpc } from "./mcp";
import { type Connection, connect } from "./oauth";

// The widgets as the host sees them: listed as ui:// resources, served with
// the MCP Apps MIME type, and fully self-contained (the host's sandbox blocks
// anything loaded from elsewhere). Needs no database.

const MCP_APP_MIME = "text/html;profile=mcp-app";
const PLAN_USAGE = "ui://stockroom/plan-usage.html";
const STOCK_TABLE = "ui://stockroom/stock-table.html";
const REORDER_FORM = "ui://stockroom/reorder-form.html";
const PO_CARD = "ui://stockroom/po-card.html";
const DASHBOARD = "ui://stockroom/inventory-dashboard.html";
const IMPORT_PROGRESS = "ui://stockroom/import-progress.html";
const WIDGET_URIS = [PLAN_USAGE, STOCK_TABLE, REORDER_FORM, PO_CARD, DASHBOARD, IMPORT_PROGRESS];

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

  it("links each tool to the screen for its intent, and every widget to at least one tool", async () => {
    const { result } = await rpc<{ tools: Tool[] }>(user.accessToken, "tools/list", {});
    const links = Object.fromEntries(
      (result?.tools ?? []).filter((tool) => tool._meta?.ui?.resourceUri).map((tool) => [tool.name, tool._meta?.ui?.resourceUri]),
    );
    // One screen per kind of intent (src/widgets/resources.ts): see or find
    // many things, decide what to buy, act on one order, get an overview.
    expect(links).toEqual({
      get_my_plan: PLAN_USAGE,
      list_stock: STOCK_TABLE,
      list_purchase_orders: STOCK_TABLE,
      suggest_reorders: REORDER_FORM,
      get_purchase_order: PO_CARD,
      create_purchase_order: PO_CARD,
      submit_purchase_order: PO_CARD,
      approve_purchase_order: PO_CARD,
      cancel_purchase_order: PO_CARD,
      receive_purchase_order: PO_CARD,
      get_inventory_dashboard: DASHBOARD,
      start_import: IMPORT_PROGRESS,
      get_import_status: IMPORT_PROGRESS,
    });
    expect(new Set(Object.values(links))).toEqual(new Set(WIDGET_URIS));
  });
});
