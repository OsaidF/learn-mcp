import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useId, useState } from "react";
import { PurchaseOrder } from "../../src/schemas/inventory";
import { PO_FORMAT, askInChat } from "../shared/ask";
import { DataTable, Field, FieldRow, FormFooter, Panel, StatusChip, type StatusTone, ToolResultGate } from "../shared/components";
import { errorText, formatCount, formatDay, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// The purchase-order card: one order, as get_purchase_order and the other
// purchase-order tools return it, with the buttons the server says THIS user
// may press now (order.actions: the same rules the tools enforce).
//
// - Submit calls submit_purchase_order through the host: it commits no money
//   and is safe to repeat.
// - Record delivery calls receive_purchase_order through the host with the
//   quantities and the delivery note number. That number makes the call safe
//   to retry: the same delivery is never counted twice.
// - Approve and Cancel commit or undo spending, so they ask in the chat
//   instead (shared/ask.ts): the model calls the tool, and the server asks the
//   user to confirm there, where they can see exactly what they agree to.

type Line = PurchaseOrder["lines"][number];

const STEPS = [
  { status: "draft", text: "Draft" },
  { status: "submitted", text: "Submitted" },
  { status: "approved", text: "Approved" },
  { status: "received", text: "Received" },
] as const;
/** Where each status sits on the timeline; partly received sits at "approved", going on to "received". */
const POSITION: Record<PurchaseOrder["status"], number> = { draft: 0, submitted: 1, approved: 2, partially_received: 2, received: 3, cancelled: -1 };

const STATUS: Record<PurchaseOrder["status"], { text: string; tone: StatusTone }> = {
  draft: { text: "Draft", tone: "neutral" },
  submitted: { text: "Waiting for approval", tone: "neutral" },
  approved: { text: "Approved", tone: "good" },
  partially_received: { text: "Part received", tone: "good" },
  received: { text: "Received", tone: "good" },
  cancelled: { text: "Cancelled", tone: "danger" },
};

export function PoCard() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom purchase order", output: PurchaseOrder });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading the purchase order…">
      {(data, received) => <Card key={received} app={app} first={data} />}
    </ToolResultGate>
  );
}

function Card({ app, first }: { app: App | null; first: PurchaseOrder }) {
  const [order, setOrder] = useState(first);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<"approve" | "cancel" | null>(null);
  const [receiving, setReceiving] = useState(false);
  const status = STATUS[order.status];
  const can = (action: PurchaseOrder["actions"][number]) => order.actions.includes(action);

  /** Calls a purchase-order tool through the host and shows the order it returns. */
  async function call(name: string, args: Record<string, unknown>): Promise<boolean> {
    if (!app) return false;
    setBusy(true);
    setError(null);
    try {
      const result = await app.callServerTool({ name, arguments: args });
      if (result.isError) throw new Error(errorText(result, "The server didn't make the change."));
      const next = PurchaseOrder.safeParse(result.structuredContent);
      if (!next.success) throw new Error("The order came back in an unexpected shape. Ask in the chat to show it again.");
      setOrder(next.data);
      void app.updateModelContext({ content: [{ type: "text", text: `In the PO card the user ran ${name} on ${next.data.po_number}; it is now ${next.data.status}.` }] });
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "The change couldn't be made.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function ask(what: "approve" | "cancel") {
    const sentence = what === "approve" ? `Approve purchase order ${order.po_number}.` : `Cancel purchase order ${order.po_number}.`;
    if (askInChat(app, sentence, [{ value: order.po_number, format: PO_FORMAT }])) setAsked(what);
  }

  const position = POSITION[order.status];
  return (
    <Panel
      title={
        <>
          {order.po_number} · {order.supplier}
        </>
      }
      subtitle={`${formatMoney(order.total)}${order.currency ? ` ${order.currency}` : ""} · created ${formatDay(order.created_at.slice(0, 10))}${order.created_by_you ? " by you" : ""}${order.expected_date ? ` · expected ${formatDay(order.expected_date)}` : ""}`}
      actions={<StatusChip tone={status.tone}>{status.text}</StatusChip>}
      live
    >
      {order.status === "cancelled" ? null : (
        <ol className="inv-timeline" aria-label="Progress">
          {STEPS.map((step, i) => (
            <li key={step.status} className={i <= position ? "done" : undefined} aria-current={i === position ? "step" : undefined}>
              {i === 2 && order.status === "partially_received" ? "Part received" : step.text}
            </li>
          ))}
        </ol>
      )}
      <DataTable<Line>
        caption={`Lines of ${order.po_number}`}
        compact
        scroll={false}
        rows={order.lines}
        rowKey={(l) => String(l.line_no)}
        columns={[
          { key: "sku", label: "SKU", format: "mono" },
          { key: "name", label: "Product" },
          { key: "qty_ordered", label: "Ordered", format: "count" },
          { key: "qty_received", label: "Received", format: "count" },
          { key: "unit_price", label: "Price", format: "money", narrowHidden: true },
          { key: "line_total", label: "Total", format: "money" },
        ]}
      />
      {/* Stored text from the order's author: shown as text only. */}
      {order.notes ? <p className="sr-muted">Notes: {order.notes}</p> : null}

      {receiving && can("receive") ? (
        <ReceiveForm order={order} busy={busy} onCancel={() => setReceiving(false)} onReceive={async (args) => (await call("receive_purchase_order", args)) && setReceiving(false)} />
      ) : (
        <div className="inv-footer">
          <div className="inv-actions">
            {can("submit") ? (
              <button type="button" className="sr-button sr-button--primary" disabled={busy || !app} onClick={() => void call("submit_purchase_order", { po_number: order.po_number })}>
                {busy ? "Submitting…" : "Submit for approval"}
              </button>
            ) : null}
            {can("approve") ? (
              <button type="button" className="sr-button sr-button--primary" disabled={!app || asked !== null} onClick={() => ask("approve")}>
                Approve…
              </button>
            ) : null}
            {can("receive") ? (
              <button type="button" className="sr-button sr-button--primary" disabled={busy || !app} onClick={() => setReceiving(true)}>
                Record delivery
              </button>
            ) : null}
            {can("cancel") ? (
              <button type="button" className="sr-button" disabled={!app || asked !== null} onClick={() => ask("cancel")}>
                Cancel order…
              </button>
            ) : null}
          </div>
          <p className="sr-muted" aria-live="polite">
            {asked
              ? `Asked in the chat to ${asked} it. Confirm there when asked.`
              : order.actions.length === 0
                ? order.next_steps.length > 0
                  ? `Next: ${order.next_steps.join("; ")}.`
                  : "Nothing more to do on this order."
                : can("approve") || can("cancel")
                  ? "Approving or cancelling asks you to confirm in the chat first."
                  : ""}
          </p>
        </div>
      )}
      {error ? (
        <p className="sr-error" role="alert">
          {error}
        </p>
      ) : null}
    </Panel>
  );
}

/** Quantities arriving now (what is still to come, by default) and the delivery note number. */
function ReceiveForm({
  order,
  busy,
  onReceive,
  onCancel,
}: {
  order: PurchaseOrder;
  busy: boolean;
  onReceive: (args: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const open = order.lines.filter((l) => l.qty_received < l.qty_ordered);
  const [quantities, setQuantities] = useState<Record<string, string>>(() => Object.fromEntries(open.map((l) => [l.sku, String(l.qty_ordered - l.qty_received)])));
  const [note, setNote] = useState("");
  const hintId = useId();

  const qty = (l: Line) => {
    const n = Number(quantities[l.sku]);
    return Number.isInteger(n) && n >= 0 && n <= l.qty_ordered - l.qty_received ? n : null;
  };
  const bad = open.filter((l) => qty(l) === null);
  const arriving = open.filter((l) => (qty(l) ?? 0) > 0);
  const hint =
    bad.length > 0
      ? `For ${bad.map((l) => l.sku).join(", ")}, use a whole number up to what is still to come.`
      : arriving.length === 0
        ? "Enter at least one quantity."
        : !/^[A-Za-z0-9_-]{1,64}$/.test(note)
          ? "Enter the delivery note number (letters, digits, - or _), so the same delivery is never counted twice."
          : null;

  return (
    <form className="inv-section" onSubmit={(e) => e.preventDefault()} aria-label={`Record a delivery for ${order.po_number}`}>
      {open.map((l) => (
        <FieldRow key={l.sku}>
          <Field label={`${l.sku} (${formatCount(l.qty_ordered - l.qty_received)} to come)`} grow>
            <input
              type="number"
              inputMode="numeric"
              min={0}
              max={l.qty_ordered - l.qty_received}
              step={1}
              value={quantities[l.sku] ?? ""}
              disabled={busy}
              onChange={(e) => setQuantities((q) => ({ ...q, [l.sku]: e.target.value }))}
            />
          </Field>
        </FieldRow>
      ))}
      <FieldRow>
        <Field label="Delivery note number" grow>
          <input type="text" value={note} maxLength={64} disabled={busy} onChange={(e) => setNote(e.target.value.trim())} placeholder="DN-5531" />
        </Field>
      </FieldRow>
      <FormFooter
        summary={
          <button type="button" className="sr-button sr-button--small" onClick={onCancel} disabled={busy}>
            Back
          </button>
        }
        action="Record delivery"
        busy={busy}
        busyText="Recording…"
        disabled={busy || Boolean(hint)}
        hint={hint}
        hintId={hintId}
        onAction={() =>
          void onReceive({ po_number: order.po_number, receipt_key: note, lines: arriving.map((l) => ({ sku: l.sku, qty: qty(l) })) })
        }
      />
    </form>
  );
}
