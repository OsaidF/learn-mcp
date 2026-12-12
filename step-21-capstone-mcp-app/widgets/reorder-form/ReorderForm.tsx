import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useId, useRef, useState } from "react";
import { PurchaseOrder, SuggestReordersOutput } from "../../src/schemas/inventory";
import { DataTable, Field, FormFooter, Notice, Panel, SectionTitle, StatusMessage, ToolResultGate } from "../shared/components";
import { errorText, formatCount, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// The reorder form: suggest_reorders' lines, grouped by supplier, with the
// quantities the user can change, and one "Create draft PO" button per supplier.
//
// The button calls create_purchase_order through the host (app.callServerTool),
// as the signed-in user, so the server checks the company, supplier and SKUs
// exactly as when the model calls it. A draft commits no money: it still needs
// submitting and a manager's approval (with its own confirmation), so pressing
// the button is enough of a "yes" here.
//
// create_purchase_order is NOT idempotent (each call makes a new order), so
// each supplier's button saves at most once, and if the host never answers,
// the form says to check the orders rather than offering a blind retry.

type Group = SuggestReordersOutput["suppliers"][number];
type Line = Group["lines"][number];
type Phase =
  | { step: "editing"; error?: string }
  | { step: "saving" }
  | { step: "saved"; poNumber: string }
  | { step: "unknown"; message: string };

const MAX_QTY = 1_000_000;

export function ReorderForm() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom reorder form", output: SuggestReordersOutput });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Working out what to order…">
      {(data, received) => <Suggestions key={received} app={app} data={data} />}
    </ToolResultGate>
  );
}

function Suggestions({ app, data }: { app: App | null; data: SuggestReordersOutput }) {
  if (data.suppliers.length === 0 && data.without_supplier.length === 0) {
    return <StatusMessage kind="empty">Nothing needs ordering: every product is above its reorder point once stock on order is counted.</StatusMessage>;
  }
  const lines = data.suppliers.reduce((sum, g) => sum + g.lines.length, 0);
  return (
    <Panel title="Reorder suggestions" subtitle={`${formatCount(lines)} product${lines === 1 ? "" : "s"} from ${formatCount(data.suppliers.length)} supplier${data.suppliers.length === 1 ? "" : "s"} · change any quantity before creating the drafts`}>
      {data.without_supplier.length > 0 ? (
        <Notice>Also low, but with no preferred supplier: {data.without_supplier.join(", ")}. A manager can set one with upsert_product.</Notice>
      ) : null}
      {data.suppliers.map((group) => (
        <SupplierOrder key={group.supplier} app={app} group={group} />
      ))}
    </Panel>
  );
}

function SupplierOrder({ app, group }: { app: App | null; group: Group }) {
  const [quantities, setQuantities] = useState<Record<string, string>>(() => Object.fromEntries(group.lines.map((l) => [l.sku, String(l.suggested_qty)])));
  const [phase, setPhase] = useState<Phase>({ step: "editing" });
  // A ref as well as state: two quick clicks can both run before React re-renders.
  const sent = useRef(false);
  const hintId = useId();

  const qty = (l: Line) => {
    const n = Number(quantities[l.sku]);
    return Number.isInteger(n) && n >= 0 && n <= MAX_QTY ? n : null;
  };
  const invalid = group.lines.filter((l) => qty(l) === null).map((l) => l.sku);
  const chosen = group.lines.filter((l) => (qty(l) ?? 0) > 0);
  const total = chosen.reduce((sum, l) => sum + (qty(l) ?? 0) * l.unit_price, 0);
  const hint =
    invalid.length > 0
      ? `Use a whole number from 0 to ${formatCount(MAX_QTY)} for ${invalid.join(", ")}.`
      : chosen.length === 0
        ? "Every quantity is 0: nothing to order from this supplier."
        : null;

  async function create() {
    if (!app || sent.current || hint) return;
    sent.current = true;
    setPhase({ step: "saving" });
    let result;
    try {
      result = await app.callServerTool({
        name: "create_purchase_order",
        arguments: { supplier: group.supplier, lines: chosen.map((l) => ({ sku: l.sku, qty: qty(l) })) },
      });
    } catch (error) {
      setPhase({
        step: "unknown",
        message:
          "The chat app didn't confirm whether the draft was created" +
          (error instanceof Error && error.message ? ` (${error.message})` : "") +
          ". Ask in the chat for the draft purchase orders before trying again, so it isn't created twice.",
      });
      return; // sent stays true: this button won't send again
    }
    if (result.isError) {
      // create_purchase_order's errors (unknown SKU, archived product) all mean nothing was created.
      sent.current = false;
      setPhase({ step: "editing", error: errorText(result, "The draft wasn't created.") });
      return;
    }
    const order = PurchaseOrder.safeParse(result.structuredContent);
    if (!order.success) {
      setPhase({ step: "unknown", message: "The draft was sent, but the reply came back in an unexpected shape. Ask in the chat for the draft purchase orders before trying again." });
      return;
    }
    setPhase({ step: "saved", poNumber: order.data.po_number });
    // Tell the model, so it doesn't create the same order again. Only the PO
    // number (a checked format) and counts: no stored names.
    void app.updateModelContext({
      content: [{ type: "text", text: `The user created draft ${order.data.po_number} (${chosen.length} lines) from the reorder form. It still needs submitting and a manager's approval.` }],
    });
  }

  const locked = phase.step !== "editing";
  return (
    <section className="inv-section" aria-label={`Order from ${group.supplier}`}>
      <SectionTitle>
        {group.supplier} <span className="sr-muted">· delivers in about {formatCount(group.lead_time_days)} days</span>
      </SectionTitle>
      <DataTable<Line>
        caption={`Suggested lines for ${group.supplier}`}
        compact
        scroll={false}
        rows={group.lines}
        rowKey={(l) => l.sku}
        columns={[
          { key: "sku", label: "SKU", format: "mono", sortable: false },
          { key: "name", label: "Product", sortable: false },
          { key: "on_hand", label: "On hand", format: "count", sortable: false, narrowHidden: true },
          { key: "on_order", label: "On order", format: "count", sortable: false, narrowHidden: true },
          { key: "unit_price", label: "Price", format: "money", sortable: false },
          {
            key: "qty",
            label: "Order",
            sortable: false,
            value: (l) => qty(l),
            render: (l) => (
              <Field label={`Quantity of ${l.sku}`} hideLabel className="inv-qty">
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={MAX_QTY}
                  step={1}
                  value={quantities[l.sku] ?? ""}
                  disabled={locked}
                  onChange={(e) => setQuantities((q) => ({ ...q, [l.sku]: e.target.value }))}
                />
              </Field>
            ),
          },
        ]}
      />
      {phase.step === "saved" ? (
        <p className="sr-muted" role="status">
          Draft {phase.poNumber} created. It commits no money until it is submitted and a manager approves it; ask in the chat to submit it.
        </p>
      ) : phase.step === "unknown" ? (
        <p className="sr-error" role="alert">
          {phase.message}
        </p>
      ) : (
        <FormFooter
          summary={
            <span>
              {formatCount(chosen.length)} line{chosen.length === 1 ? "" : "s"} · {formatMoney(total)}
            </span>
          }
          action="Create draft PO"
          busy={phase.step === "saving"}
          busyText="Creating…"
          onAction={() => void create()}
          disabled={!app || Boolean(hint) || phase.step === "saving"}
          hint={hint}
          hintId={hintId}
          error={phase.step === "editing" ? phase.error : null}
        />
      )}
    </section>
  );
}
