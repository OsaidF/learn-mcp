import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { Draft } from "../../src/schemas/draft";
import { DataTable, Panel, StatusMessage, ToolResultGate } from "../shared/components";
import { formatDay } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import "./DraftOrder.css";

// The draft order (step 19): shows view_draft's result, the order the user is
// building up in chat (kept in their own Durable Object), for them to check.
//
// Its two buttons don't save or delete anything themselves. They put a fixed
// sentence into the chat as the user (app.sendMessage), and the model then
// calls submit_draft or clear_draft, which ask the user to confirm (step 16).
// So a click is never the only "yes" to a write, and the confirmation stays
// with the host, where the user can see what they're agreeing to.

type Line = Draft["lines"][number];

export function DraftOrder() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom draft order", output: Draft });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading your draft…">
      {(data, received) => <DraftCard key={received} app={app} draft={data} />}
    </ToolResultGate>
  );
}

function DraftCard({ app, draft }: { app: App | null; draft: Draft }) {
  const [asked, setAsked] = useState<"submit" | "discard" | null>(null);

  if (draft.lines.length === 0 && !draft.customer) {
    return <StatusMessage kind="empty">Your draft order is empty. Ask in the chat to add products to it.</StatusMessage>;
  }

  function ask(what: "submit" | "discard") {
    setAsked(what);
    void app?.sendMessage({
      role: "user",
      // Fixed words only, never the customer or product names: this message is
      // sent AS THE USER, and stored text in it would carry their authority (step 16).
      content: [{ type: "text", text: what === "submit" ? "Submit my draft order." : "Discard my draft order." }],
    });
  }

  const units = draft.lines.reduce((sum, l) => sum + l.quantity, 0);
  const ready = Boolean(draft.customer) && draft.lines.length > 0;
  return (
    <Panel
      title="Draft order"
      // The customer is stored text (the user's own words): shown as text only.
      subtitle={`${draft.customer ?? "No customer yet"} · ${draft.order_date ? formatDay(draft.order_date) : "dated the day it's submitted"}`}
    >
      <DataTable<Line>
        caption="Products in the draft"
        compact
        scroll={false}
        rows={draft.lines}
        rowKey={(l) => l.product}
        columns={[
          { key: "product", label: "Product" },
          { key: "quantity", label: "Quantity", format: "count" },
        ]}
        empty={<p className="sr-muted">No products yet.</p>}
      />
      <div className="sr-form-foot">
        <span className="sr-muted">
          {draft.lines.length} product{draft.lines.length === 1 ? "" : "s"}, {units} unit{units === 1 ? "" : "s"}. Prices are set when it's submitted.
        </span>
        <span className="draft-actions">
          <button type="button" className="sr-button" onClick={() => ask("discard")} disabled={!app || asked !== null}>
            Discard…
          </button>
          <button type="button" className="sr-button sr-button--primary" onClick={() => ask("submit")} disabled={!app || !ready || asked !== null}>
            Submit…
          </button>
        </span>
      </div>
      <p className="sr-muted" aria-live="polite">
        {asked
          ? `Asked in the chat to ${asked} it. Confirm there when asked.`
          : !ready
            ? "Add a customer and at least one product before submitting."
            : "You'll be asked to confirm in the chat before anything is saved."}
      </p>
    </Panel>
  );
}
