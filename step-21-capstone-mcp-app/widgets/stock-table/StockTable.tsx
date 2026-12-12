import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { z } from "zod";
import { ListPurchaseOrdersOutput, ListStockOutput, type StockRow } from "../../src/schemas/inventory";
import { PO_FORMAT, SKU_FORMAT, askInChat } from "../shared/ask";
import { type Column, DataTable, Panel, Segmented, StatusChip, StatusMessage, ToolResultGate } from "../shared/components";
import { errorText, formatCount, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// The stock table: list_stock's products, or list_purchase_orders' orders
// ("order mode"), sortable, with more pages loaded in place.
//
// Calls it makes, all through the host as the signed-in user, so the server
// checks the company and role on each exactly as when the model calls them:
// - "Load more" and the All / Low switch call the same tool again
//   (app.callServerTool), with the arguments the model used.
// - "Details" / "Open" and "Suggest reorders" put a fixed request into the
//   chat (shared/ask.ts), so the model opens the product, order or form.
// - After loading more, it tells the model what is on screen (updateModelContext).

type Order = ListPurchaseOrdersOutput["orders"][number];
const Result = z.union([ListStockOutput, ListPurchaseOrdersOutput]);
type Result = z.infer<typeof Result>;
const Args = z.record(z.string(), z.unknown());
type Args = z.infer<typeof Args>;

const STATUS_TONE: Record<Order["status"], "neutral" | "good" | "danger"> = {
  draft: "neutral",
  submitted: "neutral",
  approved: "good",
  partially_received: "good",
  received: "good",
  cancelled: "danger",
};
const STATUS_TEXT: Record<Order["status"], string> = {
  draft: "Draft",
  submitted: "Waiting for approval",
  approved: "Approved",
  partially_received: "Part received",
  received: "Received",
  cancelled: "Cancelled",
};

export function StockTable() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom stock table", output: Result, input: Args });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading…">
      {(data, received, input) =>
        "products" in data ? (
          <Products key={received} app={app} first={data} args={input} />
        ) : (
          <Orders key={received} app={app} first={data} args={input} />
        )
      }
    </ToolResultGate>
  );
}

/** Loads the next page of the same list, with the same arguments. */
function usePages<Row>(app: App | null, tool: string, args: Args | undefined, first: { page: number; has_more: boolean }, rowsOf: (data: unknown) => Row[] | null) {
  const [page, setPage] = useState(first.page);
  const [hasMore, setHasMore] = useState(first.has_more);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function next(append: (rows: Row[]) => number) {
    if (!app || !args) return;
    setLoading(true);
    setError(null);
    try {
      const result = await app.callServerTool({ name: tool, arguments: { ...args, page: page + 1 } });
      if (result.isError) throw new Error(errorText(result, "The next page couldn't be loaded."));
      const rows = rowsOf(result.structuredContent);
      if (!rows) throw new Error("The next page arrived in an unexpected shape.");
      const shown = append(rows);
      const more = Boolean((result.structuredContent as { has_more?: boolean }).has_more);
      setPage(page + 1);
      setHasMore(more);
      void app.updateModelContext({
        content: [{ type: "text", text: `The user loaded page ${page + 1} of ${tool} in the table: ${shown} rows shown.${more ? " More remain." : " That is all of them."}` }],
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The next page couldn't be loaded.");
    } finally {
      setLoading(false);
    }
  }
  // Without the tool's arguments the widget can't ask for the same list, so it offers no button.
  return { canLoad: hasMore && app !== null && args !== undefined, hasMore, loading, error, next };
}

type PageState = { canLoad: boolean; hasMore: boolean; loading: boolean; error: string | null };

function Footer({ pages, onMore, noun }: { pages: PageState; onMore: () => void; noun: string }) {
  return (
    <>
      {pages.error ? (
        <StatusMessage kind="error" inline>
          {pages.error}
        </StatusMessage>
      ) : null}
      {pages.canLoad ? (
        <button type="button" className="sr-button sr-button--small" onClick={onMore} disabled={pages.loading}>
          {pages.loading ? "Loading…" : "Load more"}
        </button>
      ) : pages.hasMore ? (
        <p className="sr-muted">More {noun} match. Ask in the chat for the next page.</p>
      ) : (
        <p className="sr-muted">That's all of them.</p>
      )}
    </>
  );
}

// --- products --------------------------------------------------------------------

const PRODUCT_COLUMNS: Column<StockRow>[] = [
  { key: "sku", label: "SKU", format: "mono", firstDirection: "asc" },
  {
    key: "name",
    label: "Product",
    // Stored text: React renders it as text, never as HTML.
    render: (p) => (
      <>
        {p.name} {p.low ? <StatusChip tone="danger">Low</StatusChip> : null}
        {p.active ? null : <div className="inv-name-sub">Archived</div>}
      </>
    ),
  },
  { key: "on_hand", label: "On hand", format: "count" },
  { key: "reorder_point", label: "Reorder at", format: "count", narrowHidden: true },
  { key: "on_order", label: "On order", format: "count" },
  { key: "preferred_supplier", label: "Supplier", narrowHidden: true },
];

/** The products view. Switching All / Low loads a new first page and starts the list over. */
function Products({ app, first, args }: { app: App | null; first: ListStockOutput; args?: Args }) {
  const [view, setView] = useState({ data: first, args, count: 0 });
  const [switching, setSwitching] = useState<"all" | "low" | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const lowOnly = Boolean(view.args?.low_only);

  async function show(which: "all" | "low") {
    if (!app) return;
    setSwitching(which);
    setSwitchError(null);
    try {
      const next = { ...(view.args ?? {}), low_only: which === "low", page: 1 };
      const result = await app.callServerTool({ name: "list_stock", arguments: next });
      if (result.isError) throw new Error(errorText(result, "The list couldn't be loaded."));
      const parsed = ListStockOutput.safeParse(result.structuredContent);
      if (!parsed.success) throw new Error("The list arrived in an unexpected shape.");
      setView({ data: parsed.data, args: next, count: view.count + 1 });
    } catch (e) {
      setSwitchError(e instanceof Error ? e.message : "The list couldn't be loaded.");
    } finally {
      setSwitching(null);
    }
  }

  const total = view.data.total;
  return (
    <Panel
      title={`${formatCount(total)} product${total === 1 ? "" : "s"}${lowOnly ? " running low" : ""}`}
      subtitle={lowOnly ? "At or below their reorder point" : "Low items first"}
      actions={
        <Segmented
          label="Which products"
          options={[
            { value: "all", label: "All" },
            { value: "low", label: "Low" },
          ]}
          value={lowOnly ? "low" : "all"}
          onChange={(value) => void show(value)}
          disabled={!app || switching !== null}
          busy={switching}
        />
      }
    >
      {switchError ? (
        <StatusMessage kind="error" inline>
          {switchError}
        </StatusMessage>
      ) : null}
      <ProductList key={view.count} app={app} first={view.data} args={view.args} lowOnly={lowOnly} />
    </Panel>
  );
}

function ProductList({ app, first, args, lowOnly }: { app: App | null; first: ListStockOutput; args?: Args; lowOnly: boolean }) {
  const [rows, setRows] = useState(first.products);
  const pages = usePages(app, "list_stock", args, first, (data) => {
    const parsed = ListStockOutput.safeParse(data);
    return parsed.success ? parsed.data.products : null;
  });
  return (
    <>
      <DataTable
        columns={PRODUCT_COLUMNS}
        rows={rows}
        rowKey={(p) => p.sku}
        caption="Products"
        rowAction={{
          text: "Details",
          label: (p) => `Details of ${p.sku}`,
          onClick: (p) => askInChat(app, `Show product ${p.sku}.`, [{ value: p.sku, format: SKU_FORMAT }]),
        }}
        empty={<p className="sr-muted">{lowOnly ? "Nothing is running low." : "No products match."}</p>}
      />
      <div className="inv-footer">
        <Footer pages={pages} noun="products" onMore={() => void pages.next((more) => (setRows((r) => [...r, ...more]), rows.length + more.length))} />
        {rows.some((p) => p.low) ? (
          <button type="button" className="sr-button" onClick={() => askInChat(app, "What should we reorder?")} disabled={!app}>
            Suggest reorders…
          </button>
        ) : null}
      </div>
    </>
  );
}

// --- purchase orders ----------------------------------------------------------------

const ORDER_COLUMNS: Column<Order>[] = [
  { key: "po_number", label: "Order", format: "mono", firstDirection: "asc" },
  { key: "supplier", label: "Supplier" },
  { key: "status", label: "Status", value: (o) => STATUS_TEXT[o.status], render: (o) => <StatusChip tone={STATUS_TONE[o.status]}>{STATUS_TEXT[o.status]}</StatusChip> },
  { key: "lines", label: "Lines", format: "count", narrowHidden: true },
  { key: "total", label: "Total", format: "money" },
  { key: "created_at", label: "Created", format: "date", value: (o) => o.created_at.slice(0, 10), narrowHidden: true },
];

function Orders({ app, first, args }: { app: App | null; first: ListPurchaseOrdersOutput; args?: Args }) {
  const [rows, setRows] = useState(first.orders);
  const pages = usePages(app, "list_purchase_orders", args, first, (data) => {
    const parsed = ListPurchaseOrdersOutput.safeParse(data);
    return parsed.success ? parsed.data.orders : null;
  });
  const value = rows.reduce((sum, o) => sum + o.total, 0);
  return (
    <Panel
      title={`${formatCount(first.total)} purchase order${first.total === 1 ? "" : "s"}`}
      subtitle={`${typeof args?.status === "string" ? `${STATUS_TEXT[args.status as Order["status"]] ?? args.status} · ` : ""}${formatMoney(value)} in the orders shown`}
    >
      <DataTable
        columns={ORDER_COLUMNS}
        rows={rows}
        rowKey={(o) => o.po_number}
        caption="Purchase orders"
        rowAction={{
          text: "Open",
          label: (o) => `Open ${o.po_number}`,
          onClick: (o) => askInChat(app, `Show purchase order ${o.po_number}.`, [{ value: o.po_number, format: PO_FORMAT }]),
        }}
        empty={<p className="sr-muted">No purchase orders match.</p>}
      />
      <div className="inv-footer">
        <Footer pages={pages} noun="orders" onMore={() => void pages.next((more) => (setRows((r) => [...r, ...more]), rows.length + more.length))} />
      </div>
    </Panel>
  );
}
