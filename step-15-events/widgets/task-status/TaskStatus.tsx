import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { type ReportState, ReportStatusOutput } from "../../src/schemas/sales-report";
import { formatCount, formatMoney } from "../shared/format";
import "./TaskStatus.css";

// The TaskStatus widget: follows a sales report from generate_sales_report
// while it is built, then shows the finished report.
//
// Whatever way the report was started, its ID is the same: the report_id in
// a plain answer, or the taskId of a task (they are the same ID, which is also
// the Workflow run's). The widget then follows it with get_report_status
// through the host (app.callServerTool), the standard MCP Apps call every
// host supports, so it works whether or not the host supports MCP tasks.
// That call carries the user's own connection, so the server scopes it to
// their company like any other.

/** How often to check a report still being built. */
const POLL_MS = 3_000;
/** Stop checking after this long; the user can ask in the chat instead. */
const GIVE_UP_MS = 15 * 60_000;

/** What the tool's result can carry: a report_id, a task's ID, or a size question. */
const Answer = z.looseObject({
  report_id: z.string().optional(),
  needs_confirmation: z.boolean().optional(),
  months: z.number().optional(),
  orders: z.number().optional(),
});

type Start =
  | { kind: "waiting" }
  | { kind: "follow"; reportId: string }
  | { kind: "question"; months: number; orders: number }
  | { kind: "error"; message: string };

const STATUS_WORDS: Record<ReportState["status"], string> = {
  queued: "Queued",
  running: "Building",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Built, waiting for an admin's approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

const label = (r: { from_month: string; to_month: string }) => {
  const year = r.from_month.slice(0, 4);
  return r.from_month === `${year}-01` && r.to_month === `${year}-12` ? year : `${r.from_month} to ${r.to_month}`;
};

/** A built report: nothing more to show while it waits for approval. */
const settled = (r: ReportState) => r.finished || r.status === "awaiting_approval";

export function TaskStatus() {
  const [start, setStart] = useState<Start>({ kind: "waiting" });
  const { app, error } = useApp({
    appInfo: { name: "Stockroom report status", version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        if (result.isError) {
          const text = result.content?.find((block) => block.type === "text");
          setStart({ kind: "error", message: text && "text" in text ? text.text : "The report couldn't be started." });
          return;
        }
        // A task's ID sits at the top of the result; a plain answer's in structuredContent.
        const taskId = (result as { taskId?: unknown }).taskId;
        const answer = Answer.safeParse(result.structuredContent ?? {});
        if (answer.success && answer.data.needs_confirmation) {
          setStart({ kind: "question", months: answer.data.months ?? 0, orders: answer.data.orders ?? 0 });
        } else if (answer.success && answer.data.report_id) {
          setStart({ kind: "follow", reportId: answer.data.report_id });
        } else if (typeof taskId === "string") {
          setStart({ kind: "follow", reportId: taskId });
        } else {
          setStart({ kind: "error", message: "The result arrived in an unexpected shape, so it can't be shown here." });
        }
      };
    },
  });
  useHostStyles(app, app?.getHostContext());

  if (error) return <p className="sr-widget sr-error">Couldn't connect to the chat app: {error.message}</p>;
  switch (start.kind) {
    case "waiting":
      return (
        <p className="sr-widget sr-muted" aria-live="polite">
          Starting the report…
        </p>
      );
    case "error":
      return (
        <p className="sr-widget sr-error" role="alert">
          {start.message}
        </p>
      );
    case "question":
      return (
        <p className="sr-widget" aria-live="polite">
          This report covers {start.months} months ({formatCount(start.orders)} orders). Confirm in the chat to build it.
        </p>
      );
    case "follow":
      return <Follow key={start.reportId} app={app} reportId={start.reportId} />;
  }
}

function Follow({ app, reportId }: { app: App | null; reportId: string }) {
  const [report, setReport] = useState<ReportState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!app) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const began = Date.now();

    async function check() {
      try {
        const result = await app!.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } });
        if (result.isError) {
          const text = result.content.find((block) => block.type === "text");
          throw new Error(text && "text" in text ? text.text : "The report's status couldn't be read.");
        }
        const parsed = ReportStatusOutput.safeParse(result.structuredContent);
        const next = parsed.success ? parsed.data.reports[0] : undefined;
        if (!next) throw new Error("The report's status arrived in an unexpected shape.");
        if (stopped) return;
        setReport(next);
        setProblem(null);
        if (settled(next)) return;
      } catch (error) {
        if (stopped) return;
        setProblem(error instanceof Error ? error.message : String(error));
      }
      if (Date.now() - began > GIVE_UP_MS) {
        setProblem("Still not finished. Ask in the chat for the report's status.");
        return;
      }
      timer = setTimeout(check, POLL_MS);
    }
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, reportId]);

  if (!report) {
    return (
      <p className={`sr-widget ${problem ? "sr-error" : "sr-muted"}`} aria-live="polite">
        {problem ?? "Loading the report…"}
      </p>
    );
  }
  return (
    <section className="sr-widget task" aria-live="polite">
      <header className="task-head">
        <h2 className="task-title">Sales report, {label(report)}</h2>
        <span className={`task-chip task-chip--${report.status}`}>{STATUS_WORDS[report.status]}</span>
      </header>
      <Progress report={report} />
      {report.reason && <p className={report.status === "cancelled" ? "sr-muted" : "sr-error"}>{report.reason}</p>}
      {problem && <p className="sr-error">{problem}</p>}
      {report.summary && <Summary report={report} />}
    </section>
  );
}

function Progress({ report }: { report: ReportState }) {
  if (report.status === "awaiting_confirmation") {
    return (
      <p>
        {formatCount(report.orders_total ?? 0)} orders to read. Confirm the size in the chat to build it.
      </p>
    );
  }
  if (report.status !== "queued" && report.status !== "running") return null;
  const total = report.pages_total;
  const percent = total ? Math.min(100, Math.round((report.pages_done / total) * 100)) : 0;
  return (
    <div className="task-progress">
      <div
        className="task-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={total ? percent : undefined}
        aria-label="Report progress"
      >
        <div className={`task-bar-fill${total ? "" : " task-bar-fill--unknown"}`} style={total ? { width: `${percent}%` } : undefined} />
      </div>
      <p className="sr-muted">
        {total
          ? `Page ${report.pages_done} of ${total} (${formatCount(report.orders_total ?? 0)} orders)`
          : report.status === "queued"
            ? "Queued"
            : "Counting orders…"}
      </p>
    </div>
  );
}

function Summary({ report }: { report: ReportState }) {
  const s = report.summary!;
  const top = Math.max(...s.months.map((m) => m.revenue), 0);
  return (
    <>
      <dl className="task-totals">
        <div>
          <dt>Revenue</dt>
          <dd>{formatMoney(s.revenue)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCount(s.orders)}</dd>
        </div>
        <div>
          <dt>Units</dt>
          <dd>{formatCount(s.units)}</dd>
        </div>
        <div>
          <dt>Customers</dt>
          <dd>{formatCount(s.customers)}</dd>
        </div>
      </dl>
      <table className="task-months">
        <caption className="sr-muted">Revenue by month</caption>
        <thead>
          <tr>
            <th scope="col">Month</th>
            <th scope="col">Orders</th>
            <th scope="col">Revenue</th>
            <th scope="col" aria-hidden="true" />
          </tr>
        </thead>
        <tbody>
          {s.months.map((m) => (
            <tr key={m.month}>
              <th scope="row">{m.month}</th>
              <td>{formatCount(m.orders)}</td>
              <td>{formatMoney(m.revenue)}</td>
              <td aria-hidden="true">
                <span className="task-spark" style={{ width: `${top ? (m.revenue / top) * 100 : 0}%` }} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="task-tops">
        <Top title="Top products" rows={s.top_products.map((p) => ({ name: p.product, revenue: p.revenue }))} />
        <Top title="Top customers" rows={s.top_customers.map((c) => ({ name: c.customer, revenue: c.revenue }))} />
      </div>
    </>
  );
}

function Top({ title, rows }: { title: string; rows: { name: string; revenue: number }[] }) {
  return (
    <div>
      <h3 className="task-subtitle">{title}</h3>
      {rows.length === 0 ? (
        <p className="sr-muted">None in this period.</p>
      ) : (
        <ol className="task-top">
          {rows.map((row) => (
            <li key={row.name}>
              <span>{row.name}</span>
              <span className="task-num">{formatMoney(row.revenue)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
