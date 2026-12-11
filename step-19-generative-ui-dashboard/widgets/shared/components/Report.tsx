import type { ReactNode } from "react";
import { Panel } from "./Panel";

// Report parts: long-running work the user follows (a sales report built by
// the Workflow, a bulk import on the queue), then its result. A Report is a
// Panel with a status chip and a live region, so the screen reader hears it
// move from "Building" to "Published".

export type StatusTone = "neutral" | "good" | "danger";

/** The state in words, in a pill. Words carry the meaning; colour only supports it. */
export function StatusChip({ tone = "neutral", children }: { tone?: StatusTone; children: ReactNode }) {
  return <span className={`sr-chip sr-chip--${tone}`}>{children}</span>;
}

/**
 * How far along the work is. percent null means "running, size not known yet":
 * a moving stripe instead of a number (still for reduced-motion users).
 */
export function ProgressBar({ percent, label, caption }: { percent: number | null; label: string; caption?: ReactNode }) {
  const known = percent !== null;
  const value = known ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
  return (
    <div className="sr-progress">
      <div className="sr-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? value : undefined} aria-label={label}>
        <div className={`sr-progress-fill${known ? "" : " unknown"}`} style={known ? { width: `${value}%` } : undefined} />
      </div>
      {caption ? <p className="sr-muted">{caption}</p> : null}
    </div>
  );
}

/** A followed piece of work: title, status chip, then progress, problems and the result. */
export function Report({ title, status, tone, children }: { title: ReactNode; status: string; tone?: StatusTone; children?: ReactNode }) {
  return (
    <Panel title={title} actions={<StatusChip tone={tone}>{status}</StatusChip>} live className="sr-report">
      {children}
    </Panel>
  );
}

/** Sections of a finished report side by side, wrapping on narrow hosts. */
export function ReportColumns({ children }: { children: ReactNode }) {
  return <div className="sr-report-columns">{children}</div>;
}

/** A small heading inside a report or a dashboard. */
export function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="sr-subtitle">{children}</h3>;
}
