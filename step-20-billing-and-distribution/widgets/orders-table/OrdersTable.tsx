import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useMemo, useState } from "react";
import { ListOrdersFilters, ListOrdersOutput, type OrderSummary } from "../../src/schemas/orders";
import { type Column, DataTable, Panel, StatusMessage, ToolResultGate } from "../shared/components";
import { describePeriod, errorText, formatCount, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import "./OrdersTable.css";

// The orders table: shows list_orders' result in the chat, built from the
// library's Panel and DataTable.
//
// Everything it needs arrives in the tool result (structuredContent), checked
// against the same schema the server uses. The only calls it makes go back
// through the host with the standard MCP Apps API:
// - "Load more" calls list_orders again (app.callServerTool) with the same
//   filters and next_cursor. The server checks the user's token and company
//   on that call exactly as on any other, so the widget can't see more than
//   the user could ask for in chat.
// - "Ask" puts a question about one order into the chat (app.sendMessage).
// - After loading more, it tells the model what the user is now looking at
//   (app.updateModelContext), without adding a chat message.

const COLUMNS: Column<OrderSummary>[] = [
  { key: "order_number", label: "Order", format: "mono", firstDirection: "asc" },
  { key: "order_date", label: "Date", format: "date" },
  {
    key: "customer",
    label: "Customer",
    // Stored text: React renders it as text, never as HTML (step 16).
    render: (order) => (
      <>
        {order.customer}
        {order.note ? (
          <div className="order-note" title="Note on the order">
            {order.note}
          </div>
        ) : null}
      </>
    ),
  },
  {
    key: "items",
    label: "Items",
    sortable: false,
    narrowHidden: true,
    render: (order) => (
      <div className="order-items" title={order.items}>
        {order.items}
      </div>
    ),
  },
  { key: "units", label: "Units", format: "count", narrowHidden: true },
  { key: "total", label: "Total", format: "money" },
];

/** Ties fall back to newest first, the server's own order. */
const newestFirst = (a: OrderSummary, b: OrderSummary) => b.order_date.localeCompare(a.order_date);

export function OrdersTable() {
  const { app, connectError, state } = useToolResult({
    name: "Stockroom orders table",
    output: ListOrdersOutput,
    input: ListOrdersFilters,
  });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading orders…">
      {/* Each new tool result gets a fresh table (key), so loaded pages and sorting reset. */}
      {(data, received, input) => <Orders key={received} app={app} first={data} filters={input} />}
    </ToolResultGate>
  );
}

function Orders({ app, first, filters }: { app: App | null; first: ListOrdersOutput; filters?: ListOrdersFilters }) {
  const [orders, setOrders] = useState<OrderSummary[]>(first.orders);
  const [cursor, setCursor] = useState<string | null>(first.next_cursor);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const total = useMemo(() => orders.reduce((sum, o) => sum + o.total, 0), [orders]);

  // The next page's cursor only works with the filters it was made for. If
  // the host didn't pass the tool's arguments, the widget can't know them, so
  // it offers no button rather than one that fails.
  const canLoadMore = cursor !== null && filters !== undefined && app !== null;

  async function loadMore() {
    if (!app || !cursor || !filters) return;
    setLoading(true);
    setLoadError(null);
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor } });
      if (result.isError) throw new Error(errorText(result, "The server couldn't load more orders."));
      const page = ListOrdersOutput.safeParse(result.structuredContent);
      if (!page.success) throw new Error("The next page arrived in an unexpected shape.");
      const all = [...orders, ...page.data.orders];
      setOrders(all);
      setCursor(page.data.next_cursor);
      // Quietly keep the model in step with the screen, so "the last one" or
      // "the oldest here" in the user's next message means what they see.
      void app.updateModelContext({
        content: [
          {
            type: "text",
            text:
              `The user loaded more orders in the orders table: ${all.length} shown, ` +
              `from ${all.at(-1)?.order_number} (${all.at(-1)?.order_date}) to ${all[0]?.order_number} (${all[0]?.order_date}).` +
              (page.data.next_cursor ? " More remain." : " That is all of them."),
          },
        ],
      });
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Couldn't load more orders.");
    } finally {
      setLoading(false);
    }
  }

  function ask(order: OrderSummary) {
    void app?.sendMessage({
      role: "user",
      // Only the order number and date, both checked formats: never the customer
      // name or note. This message is sent AS THE USER, so stored text in it
      // would reach the model with the user's authority (step 16).
      content: [{ type: "text", text: `Tell me about order ${order.order_number} (${order.order_date}).` }],
    });
  }

  if (orders.length === 0) {
    return (
      <StatusMessage kind="empty">
        No orders match{filters ? ` these filters${describeFilters(filters)}` : ""}. Try a wider period, or check the customer or product name.
      </StatusMessage>
    );
  }

  const count = first.matching ?? orders.length;
  return (
    <Panel
      title={`${formatCount(count)} order${count === 1 ? "" : "s"}`}
      subtitle={
        <span aria-live="polite">
          {describeFilters(filters).replace(/^ · /, "")}
          {first.matching !== null && first.matching > orders.length ? ` · showing ${formatCount(orders.length)}` : ""}
          {` · ${formatMoney(total)} in the orders shown`}
        </span>
      }
    >
      <DataTable
        columns={COLUMNS}
        rows={orders}
        rowKey={(order) => order.order_number}
        caption="Orders"
        initialSort={{ key: "order_date", direction: "desc" }}
        tieBreak={newestFirst}
        rowAction={{ text: "Ask", label: (order) => `Ask about order ${order.order_number}`, onClick: ask }}
      />
      <footer className="orders-footer">
        {loadError && (
          <StatusMessage kind="error" inline>
            {loadError}
          </StatusMessage>
        )}
        {canLoadMore ? (
          <button type="button" className="sr-button sr-button--small" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : cursor !== null ? (
          <p className="sr-muted">More orders match. Ask in the chat to see the next page.</p>
        ) : (
          <p className="sr-muted">That's all of them.</p>
        )}
      </footer>
    </Panel>
  );
}

function describeFilters(filters?: ListOrdersFilters): string {
  if (!filters) return "";
  const parts: string[] = [];
  if (filters.start_date || filters.end_date) parts.push(describePeriod(filters.start_date, filters.end_date));
  if (filters.customer) parts.push(`customer “${filters.customer}”`);
  if (filters.product) parts.push(`product “${filters.product}”`);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}
