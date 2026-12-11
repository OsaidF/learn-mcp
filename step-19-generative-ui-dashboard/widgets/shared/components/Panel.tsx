import type { ReactNode } from "react";
import type { ToolResultState } from "../useToolResult";

// The frame every widget and every dashboard panel sits in: a title, an
// optional line under it, optional controls on the right, then the content.
// The host draws the card border (prefersBorder), so the panel adds none.

export type PanelProps = {
  /** What the panel shows, in a few words: "Sales by month", "Orders". */
  title: ReactNode;
  /** One muted line under the title: the period, a count, a total. */
  subtitle?: ReactNode;
  /** Controls on the right of the title (a segmented switch, a button). */
  actions?: ReactNode;
  /** Announce changes to screen readers (a report that updates itself). */
  live?: boolean;
  className?: string;
  children?: ReactNode;
};

export function Panel({ title, subtitle, actions, live, className, children }: PanelProps) {
  return (
    <section className={["sr-widget", "sr-panel", className].filter(Boolean).join(" ")} aria-live={live ? "polite" : undefined}>
      <header className="sr-panel-head">
        <div className="sr-panel-heading">
          <h2 className="sr-title">{title}</h2>
          {subtitle ? <div className="sr-muted">{subtitle}</div> : null}
        </div>
        {actions ? <div className="sr-panel-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  );
}

/**
 * A one-line message: loading, an error, or nothing to show. On its own it
 * stands in for the whole widget; `inline` puts it inside a panel instead.
 */
export function StatusMessage({ kind, inline, children }: { kind: "loading" | "error" | "empty"; inline?: boolean; children: ReactNode }) {
  const frame = inline ? "" : "sr-widget ";
  if (kind === "error") {
    return (
      <p className={`${frame}sr-error`} role="alert">
        {children}
      </p>
    );
  }
  return (
    <p className={`${frame}sr-muted`} aria-live="polite">
      {children}
    </p>
  );
}

/**
 * The three states every widget fed by useToolResult goes through, in one
 * place: waiting for the result, the tool's own error, then the content. The
 * children get the checked result and its count (key on `received` to start
 * over when the model calls the tool again).
 */
export function ToolResultGate<Output, Input>({
  connectError,
  state,
  loading,
  children,
}: {
  connectError: Error | null;
  state: ToolResultState<Output, Input>;
  /** What is loading, e.g. "Loading orders…". */
  loading: string;
  children: (data: Output, received: number, input: Input | undefined) => ReactNode;
}) {
  if (connectError) return <StatusMessage kind="error">Couldn't connect to the chat app: {connectError.message}</StatusMessage>;
  if (state.status === "waiting") return <StatusMessage kind="loading">{loading}</StatusMessage>;
  if (state.status === "error") return <StatusMessage kind="error">{state.message}</StatusMessage>;
  return <>{children(state.data, state.received, state.input)}</>;
}
