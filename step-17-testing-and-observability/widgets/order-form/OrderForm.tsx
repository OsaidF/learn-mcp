import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useId, useMemo, useRef, useState } from "react";
import { CreatedOrder, OrderFormOutput } from "../../src/schemas/order-form";
import { formatDay, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import "./OrderForm.css";

// The order form: shown by open_order_form, and it saves the order itself.
//
// How the widget calls a tool back through the host:
//
//   widget ── app.callServerTool({ name: "create_order", arguments }) ──▶ host
//   host   ── tools/call create_order (the user's own connection)     ──▶ this MCP server
//   server ── checks token, company, customer, products, date; saves  ──▶ result
//   host   ── the CallToolResult                                       ──▶ widget
//
// The widget never talks to the server directly (the iframe sandbox blocks
// that) and never sees a token: the host makes the call on the user's
// behalf, so create_order runs every check it runs when the model calls it.
//
// Pressing "Create order" is the user's explicit confirmation. create_order is
// not idempotent (each call saves a new order), so the form makes sure one
// press saves at most one order, and tells the model when it's done so the
// model doesn't save it a second time.

type Line = { id: number; product: string; quantity: string };
type Phase =
  | { step: "editing"; error?: string }
  | { step: "saving" }
  | { step: "saved"; order: CreatedOrder }
  // The call failed without an answer (connection lost, host error): the order
  // may or may not exist, so a blind retry could save it twice.
  | { step: "unknown"; message: string };

export function OrderForm() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom order form", output: OrderFormOutput });

  if (connectError) return <p className="sr-widget sr-error">Couldn't connect to the chat app: {connectError.message}</p>;
  if (state.status === "waiting")
    return (
      <p className="sr-widget sr-muted" aria-live="polite">
        Loading the order form…
      </p>
    );
  if (state.status === "error")
    return (
      <p className="sr-widget sr-error" role="alert">
        {state.message}
      </p>
    );
  return <Form key={state.received} app={app} data={state.data} />;
}

function Form({ app, data }: { app: App | null; data: OrderFormOutput }) {
  const ids = useId();
  const nextLine = useRef(0);
  const newLine = (product = "", quantity = "1"): Line => ({ id: nextLine.current++, product, quantity });

  // Start from what the model passed (prefill), matched against the real
  // catalogue; anything that doesn't match is listed for the user to fix.
  const initial = useMemo(() => fromPrefill(data), [data]);
  const [customer, setCustomer] = useState(initial.customer);
  const [lines, setLines] = useState<Line[]>(() =>
    initial.lines.length > 0 ? initial.lines.map((l) => newLine(l.product, String(l.quantity))) : [newLine()],
  );
  const [orderDate, setOrderDate] = useState(initial.orderDate ?? today());
  const [phase, setPhase] = useState<Phase>({ step: "editing" });
  // A ref, not state: it blocks a second press even before React re-renders.
  const submitting = useRef(false);

  const prices = useMemo(() => new Map(data.products.map((p) => [p.name, p.catalog_price])), [data.products]);
  const chosen = new Set(lines.map((l) => l.product).filter(Boolean));
  const total = lines.reduce((sum, l) => sum + (prices.get(l.product) ?? 0) * (Number(l.quantity) || 0), 0);
  const problem = validate(customer, lines);

  function update(id: number, change: Partial<Line>) {
    setLines((current) => current.map((line) => (line.id === id ? { ...line, ...change } : line)));
  }

  async function submit() {
    if (!app || problem || submitting.current) return;
    submitting.current = true;
    setPhase({ step: "saving" });

    const args = {
      customer, // the email: unique, unlike names
      items: lines.map((l) => ({ product: l.product, quantity: Number(l.quantity) })),
      order_date: orderDate,
    };

    let result;
    try {
      // The call back through the host.
      result = await app.callServerTool({ name: "create_order", arguments: args });
    } catch (error) {
      setPhase({
        step: "unknown",
        message:
          "The chat app didn't confirm whether the order was saved" +
          (error instanceof Error && error.message ? ` (${error.message})` : "") +
          ". Check the latest orders before trying again, so it isn't entered twice.",
      });
      return; // submitting stays true: this form won't send again
    }

    if (result.isError) {
      // create_order's own errors (unknown product, date in the future, ...)
      // all mean nothing was saved, so the user can fix the form and retry.
      const text = result.content.find((block) => block.type === "text");
      submitting.current = false;
      setPhase({ step: "editing", error: text && "text" in text ? text.text : "The order wasn't saved." });
      return;
    }

    const order = CreatedOrder.safeParse(result.structuredContent);
    if (!order.success) {
      setPhase({ step: "unknown", message: "The order was sent, but the reply came back in an unexpected shape. Check the latest orders before entering it again." });
      return;
    }
    setPhase({ step: "saved", order: order.data });

    // Tell the conversation, as the user, so the model knows the order exists
    // and doesn't call create_order for it again.
    void app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text:
            // Sent AS THE USER, so only checked values (number, counts, total,
            // date): no customer or product names, which are stored text (step 16).
            `I created order ${order.data.order_number} in the order form: ${order.data.lines.length} line` +
            `${order.data.lines.length === 1 ? "" : "s"}, total ${order.data.total}, dated ${order.data.order_date}. ` +
            "It's saved; don't create it again.",
        },
      ],
    });
  }

  if (phase.step === "saved") return <Receipt order={phase.order} />;

  if (data.customers.length === 0 || data.products.length === 0) {
    return (
      <p className="sr-widget sr-muted">
        This company has no {data.customers.length === 0 ? "customers" : "products"} yet, so there's nothing to order. Add some first.
      </p>
    );
  }

  const saving = phase.step === "saving";
  const locked = saving || phase.step === "unknown";

  return (
    // No native form submission: a host that sandboxes the iframe without
    // "allow-forms" blocks it silently (the submit event never fires), and
    // hosts choose their own sandbox flags. So "Create order" is a plain
    // button that calls submit() itself; onSubmit only stops Enter from trying.
    <form className="sr-widget order-form" onSubmit={(event) => event.preventDefault()} aria-busy={saving}>
      <h2 className="form-title">New order</h2>

      {initial.unmatched.length > 0 && (
        <p className="notice">
          Not in the catalogue, so left out: {initial.unmatched.join(", ")}. Pick the right {initial.unmatched.length === 1 ? "one" : "ones"} below.
        </p>
      )}

      <div className="field-row">
        <label className="field grow">
          <span>Customer</span>
          <select value={customer} onChange={(e) => setCustomer(e.target.value)} disabled={locked} required>
            <option value="">Choose a customer…</option>
            {data.customers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.name} · {c.email}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Date</span>
          <input type="date" value={orderDate} max={today()} min="2000-01-01" onChange={(e) => setOrderDate(e.target.value)} disabled={locked} required />
        </label>
      </div>
      {data.more_customers && <p className="sr-muted">Only the first {data.customers.length} customers are listed. For another, enter the order in the chat.</p>}

      <fieldset className="lines" disabled={locked}>
        <legend>Products</legend>
        {lines.map((line, index) => {
          const price = prices.get(line.product);
          const quantity = Number(line.quantity) || 0;
          return (
            <div className="line" key={line.id}>
              <label className="field grow">
                <span className={index === 0 ? undefined : "visually-hidden"}>Product</span>
                <select value={line.product} onChange={(e) => update(line.id, { product: e.target.value })} aria-label={`Product, line ${index + 1}`}>
                  <option value="">Choose a product…</option>
                  {data.products.map((p) => (
                    <option key={p.name} value={p.name} disabled={chosen.has(p.name) && p.name !== line.product}>
                      {p.name} · {formatMoney(p.catalog_price)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field qty">
                <span className={index === 0 ? undefined : "visually-hidden"}>Qty</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={10000}
                  step={1}
                  value={line.quantity}
                  onChange={(e) => update(line.id, { quantity: e.target.value })}
                  aria-label={`Quantity, line ${index + 1}`}
                />
              </label>
              <span className="line-total" aria-label={`Line ${index + 1} total`}>
                {price !== undefined ? formatMoney(price * quantity) : "—"}
              </span>
              <button
                type="button"
                className="remove"
                onClick={() => setLines((current) => current.filter((l) => l.id !== line.id))}
                disabled={lines.length === 1}
                aria-label={`Remove line ${index + 1}`}
              >
                ×
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="add"
          onClick={() => setLines((current) => [...current, newLine()])}
          disabled={lines.length >= 50 || chosen.size >= data.products.length}
        >
          + Add product
        </button>
      </fieldset>
      {data.more_products && <p className="sr-muted">Only the first {data.products.length} products are listed.</p>}

      <div className="form-foot">
        <div>
          <div className="total">
            Total <strong>{formatMoney(total)}</strong>
          </div>
          <div className="sr-muted">At today's catalog prices{orderDate !== today() ? `, dated ${formatDay(orderDate)}` : ""}.</div>
        </div>
        <button type="button" onClick={submit} className="primary" disabled={!app || problem !== null || locked} aria-describedby={problem ? `${ids}-problem` : undefined}>
          {saving ? "Saving…" : "Create order"}
        </button>
      </div>

      <div aria-live="polite">
        {problem && phase.step === "editing" && (
          <p className="sr-muted" id={`${ids}-problem`}>
            {problem}
          </p>
        )}
        {phase.step === "editing" && phase.error && (
          <p className="sr-error" role="alert">
            {phase.error}
          </p>
        )}
        {phase.step === "unknown" && (
          <p className="sr-error" role="alert">
            {phase.message}
          </p>
        )}
      </div>
    </form>
  );
}

function Receipt({ order }: { order: CreatedOrder }) {
  return (
    <div className="sr-widget receipt" role="status">
      <h2 className="form-title">
        ✓ Order {order.order_number} saved
      </h2>
      <p className="sr-muted">
        {order.customer} · {formatDay(order.order_date)}
      </p>
      <table>
        <tbody>
          {order.lines.map((line) => (
            <tr key={line.product}>
              <td>
                {line.quantity} × {line.product}
              </td>
              <td className="num sr-muted">@ {formatMoney(line.unit_price)}</td>
              <td className="num">{formatMoney(line.line_total)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={2}>
              Total
            </th>
            <td className="num">
              <strong>{formatMoney(order.total)}</strong>
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** Why the form can't be sent yet, or null when it can. The server checks everything again. */
function validate(customer: string, lines: Line[]): string | null {
  if (!customer) return "Choose a customer.";
  if (lines.some((l) => !l.product)) return "Choose a product on every line, or remove the empty line.";
  for (const l of lines) {
    const q = Number(l.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 10_000) return `Quantity for ${l.product} must be a whole number from 1 to 10,000.`;
  }
  return null;
}

function fromPrefill(data: OrderFormOutput): {
  customer: string;
  lines: { product: string; quantity: number }[];
  orderDate?: string;
  unmatched: string[];
} {
  const unmatched: string[] = [];
  let customer = "";
  const wanted = data.prefill.customer?.trim().toLowerCase();
  if (wanted) {
    const byEmail = data.customers.find((c) => c.email === wanted);
    const byName = data.customers.filter((c) => c.name.toLowerCase() === wanted);
    // A name two customers share stays unpicked: the user chooses which one.
    customer = byEmail?.email ?? (byName.length === 1 ? byName[0]!.email : "");
    if (!customer && byName.length === 0) unmatched.push(`customer “${data.prefill.customer}”`);
  }
  const lines: { product: string; quantity: number }[] = [];
  for (const item of data.prefill.items ?? []) {
    const product = data.products.find((p) => p.name.toLowerCase() === item.product.trim().toLowerCase());
    if (!product) unmatched.push(`“${item.product}”`);
    else if (!lines.some((l) => l.product === product.name)) lines.push({ product: product.name, quantity: item.quantity });
  }
  const date = data.prefill.order_date;
  return { customer, lines, orderDate: date && date <= today() ? date : undefined, unmatched };
}

/** Today in the user's own time zone, as YYYY-MM-DD (what a date input uses). */
function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}
