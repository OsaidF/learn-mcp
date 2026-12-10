import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useMemo, useState } from "react";
import { ListOrdersFilters, ListOrdersOutput, type OrderSummary } from "../../src/schemas/orders";
import { formatCount, formatDay, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import "./OrdersTable.css";

// The orders table: shows list_orders' result in the chat.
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

type SortKey = "order_date" | "order_number" | "customer" | "units" | "total";
type Sort = { key: SortKey; direction: "asc" | "desc" };

const COLUMNS: { key: SortKey | "items"; label: string; numeric?: boolean; narrowHidden?: boolean }[] = [
  { key: "order_number", label: "Order" },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "items", label: "Items", narrowHidden: true },
  { key: "units", label: "Units", numeric: true, narrowHidden: true },
  { key: "total", label: "Total", numeric: true },
];

export function OrdersTable() {
  const { app, connectError, state } = useToolResult({
    name: "Stockroom orders table",
    output: ListOrdersOutput,
    input: ListOrdersFilters,
  });

  if (connectError) {
    return <p className="sr-widget sr-error">Couldn't connect to the chat app: {connectError.message}</p>;
  }
  if (state.status === "waiting") {
    return (
      <p className="sr-widget sr-muted" aria-live="polite">
        Loading orders…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <p className="sr-widget sr-error" role="alert">
        {state.message}
      </p>
    );
  }
  // Each new tool result gets a fresh table (key), so loaded pages and sorting reset.
  return <Orders key={state.received} app={app} first={state.data} filters={state.input} />;
}

function Orders({ app, first, filters }: { app: App | null; first: ListOrdersOutput; filters?: ListOrdersFilters }) {
  const [orders, setOrders] = useState<OrderSummary[]>(first.orders);
  const [cursor, setCursor] = useState<string | null>(first.next_cursor);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>({ key: "order_date", direction: "desc" });

  const sorted = useMemo(() => sortOrders(orders, sort), [orders, sort]);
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
      if (result.isError) {
        const text = result.content.find((block) => block.type === "text");
        throw new Error(text && "text" in text ? text.text : "The server couldn't load more orders.");
      }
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

  function toggleSort(key: SortKey) {
    setSort((current) =>
      current.key === key
        ? { key, direction: current.direction === "asc" ? "desc" : "asc" }
        : { key, direction: key === "customer" || key === "order_number" ? "asc" : "desc" },
    );
  }

  if (orders.length === 0) {
    return (
      <div className="sr-widget">
        <p className="sr-muted">
          No orders match{filters ? ` these filters${describeFilters(filters)}` : ""}. Try a wider period, or check the customer
          or product name.
        </p>
      </div>
    );
  }

  return (
    <div className="sr-widget orders">
      <header className="orders-summary" aria-live="polite">
        <strong>
          {first.matching !== null
            ? `${formatCount(first.matching)} order${first.matching === 1 ? "" : "s"}`
            : `${formatCount(orders.length)} orders`}
        </strong>
        <span className="sr-muted">
          {describeFilters(filters)}
          {first.matching !== null && first.matching > orders.length ? ` · showing ${formatCount(orders.length)}` : ""}
          {` · ${formatMoney(total)} in the orders shown`}
        </span>
      </header>

      <div className="orders-scroll">
        <table>
          <thead>
            <tr>
              {COLUMNS.map((column) => (
                <th
                  key={column.key}
                  scope="col"
                  className={[column.numeric ? "num" : "", column.narrowHidden ? "narrow-hidden" : ""].join(" ")}
                  aria-sort={column.key === sort.key ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}
                >
                  {column.key === "items" ? (
                    column.label
                  ) : (
                    <button type="button" className="sort" onClick={() => toggleSort(column.key as SortKey)}>
                      {column.label}
                      <span aria-hidden="true">{column.key === sort.key ? (sort.direction === "asc" ? " ▲" : " ▼") : ""}</span>
                    </button>
                  )}
                </th>
              ))}
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((order) => (
              <tr key={order.order_number}>
                <td className="mono">{order.order_number}</td>
                <td className="nowrap">{formatDay(order.order_date)}</td>
                {/* Stored text is rendered by React as text, never as HTML (step 16). */}
                <td>
                  {order.customer}
                  {order.note ? (
                    <div className="note" title="Note on the order">
                      {order.note}
                    </div>
                  ) : null}
                </td>
                <td className="narrow-hidden" title={order.items}>
                  <div className="items">{order.items}</div>
                </td>
                <td className="num narrow-hidden">{formatCount(order.units)}</td>
                <td className="num">{formatMoney(order.total)}</td>
                <td>
                  <button type="button" className="ask" onClick={() => ask(order)} aria-label={`Ask about order ${order.order_number}`}>
                    Ask
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer className="orders-footer">
        {loadError && (
          <p className="sr-error" role="alert">
            {loadError}
          </p>
        )}
        {canLoadMore ? (
          <button type="button" className="more" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : cursor !== null ? (
          <p className="sr-muted">More orders match. Ask in the chat to see the next page.</p>
        ) : (
          <p className="sr-muted">That's all of them.</p>
        )}
      </footer>
    </div>
  );
}

function sortOrders(orders: OrderSummary[], { key, direction }: Sort): OrderSummary[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...orders].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    // Ties fall back to newest first, the server's own order.
    return order !== 0 ? order * sign : b.order_date.localeCompare(a.order_date);
  });
}

function describeFilters(filters?: ListOrdersFilters): string {
  if (!filters) return "";
  const parts: string[] = [];
  if (filters.start_date || filters.end_date) {
    parts.push(
      `${filters.start_date ? formatDay(filters.start_date) : "first order"} – ${filters.end_date ? formatDay(filters.end_date) : "latest"}`,
    );
  }
  if (filters.customer) parts.push(`customer “${filters.customer}”`);
  if (filters.product) parts.push(`product “${filters.product}”`);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}
