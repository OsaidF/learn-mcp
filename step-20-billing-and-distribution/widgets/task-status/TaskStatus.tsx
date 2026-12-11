import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { type ReportState, ReportStatusOutput } from "../../src/schemas/sales-report";
import {
  DataTable,
  KpiCards,
  ProgressBar,
  RankedBars,
  Report,
  ReportColumns,
  SectionTitle,
  StatusMessage,
  type StatusTone,
} from "../shared/components";
import { errorText, formatCount } from "../shared/format";

// The TaskStatus widget: follows a sales report from generate_sales_report
// while it is built, then shows the finished report. Built from the library's
// Report, ProgressBar, KpiCards, DataTable and RankedBars.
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

const STATUS: Record<ReportState["status"], { text: string; tone: StatusTone }> = {
  queued: { text: "Queued", tone: "neutral" },
  running: { text: "Building", tone: "neutral" },
  awaiting_confirmation: { text: "Waiting for your confirmation", tone: "neutral" },
  awaiting_approval: { text: "Built, waiting for an admin's approval", tone: "neutral" },
  published: { text: "Published", tone: "good" },
  refused: { text: "Refused", tone: "danger" },
  expired: { text: "Expired", tone: "danger" },
  failed: { text: "Failed", tone: "danger" },
  cancelled: { text: "Cancelled", tone: "neutral" },
};

const label = (r: { from_month: string; to_month: string }) => {
  const year = r.from_month.slice(0, 4);
  return r.from_month === `${year}-01` && r.to_month === `${year}-12` ? year : `${r.from_month} to ${r.to_month}`;
};

/** A built report: nothing more to show while it waits for approval. */
const settled = (r: ReportState) => r.finished || r.status === "awaiting_approval";

export function TaskStatus() {
  const [start, setStart] = useState<Start>({ kind: "waiting" });
  // Not useToolResult: the first result here is a report ID, a task or a
  // question, not one fixed shape, so this widget reads it itself.
  const { app, error } = useApp({
    appInfo: { name: "Stockroom report status", version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        if (result.isError) {
          setStart({ kind: "error", message: errorText(result, "The report couldn't be started.") });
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

  if (error) return <StatusMessage kind="error">Couldn't connect to the chat app: {error.message}</StatusMessage>;
  switch (start.kind) {
    case "waiting":
      return <StatusMessage kind="loading">Starting the report…</StatusMessage>;
    case "error":
      return <StatusMessage kind="error">{start.message}</StatusMessage>;
    case "question":
      return (
        <StatusMessage kind="empty">
          This report covers {start.months} months ({formatCount(start.orders)} orders). Confirm in the chat to build it.
        </StatusMessage>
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
        if (result.isError) throw new Error(errorText(result, "The report's status couldn't be read."));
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

  if (!report) return <StatusMessage kind={problem ? "error" : "loading"}>{problem ?? "Loading the report…"}</StatusMessage>;

  const status = STATUS[report.status];
  return (
    <Report title={`Sales report, ${label(report)}`} status={status.text} tone={status.tone}>
      <Progress report={report} />
      {report.reason && <p className={report.status === "cancelled" ? "sr-muted" : "sr-error"}>{report.reason}</p>}
      {problem && <p className="sr-error">{problem}</p>}
      {report.summary && <Summary summary={report.summary} />}
    </Report>
  );
}

function Progress({ report }: { report: ReportState }) {
  if (report.status === "awaiting_confirmation") {
    return <p>{formatCount(report.orders_total ?? 0)} orders to read. Confirm the size in the chat to build it.</p>;
  }
  if (report.status !== "queued" && report.status !== "running") return null;
  const total = report.pages_total;
  return (
    <ProgressBar
      percent={total ? (report.pages_done / total) * 100 : null}
      label="Report progress"
      caption={
        total
          ? `Page ${report.pages_done} of ${total} (${formatCount(report.orders_total ?? 0)} orders)`
          : report.status === "queued"
            ? "Queued"
            : "Counting orders…"
      }
    />
  );
}

type ReportSummary = NonNullable<ReportState["summary"]>;
type MonthRow = ReportSummary["months"][number];

function Summary({ summary }: { summary: ReportSummary }) {
  const top = Math.max(...summary.months.map((m) => m.revenue), 0);
  return (
    <>
      <KpiCards
        label="Report totals"
        items={[
          { label: "Revenue", value: summary.revenue, format: "money" },
          { label: "Orders", value: summary.orders, format: "count" },
          { label: "Units", value: summary.units, format: "count" },
          { label: "Customers", value: summary.customers, format: "count" },
        ]}
      />
      <DataTable<MonthRow>
        caption="Revenue by month"
        showCaption
        scroll={false}
        compact
        rows={summary.months}
        rowKey={(m) => m.month}
        columns={[
          { key: "month", label: "Month", format: "mono", firstDirection: "asc" },
          { key: "orders", label: "Orders", format: "count" },
          { key: "revenue", label: "Revenue", format: "money" },
          {
            key: "spark",
            label: "",
            sortable: false,
            narrowHidden: true,
            render: (m) => <span className="sr-spark" aria-hidden="true" style={{ width: `${top ? (m.revenue / top) * 100 : 0}%` }} />,
          },
        ]}
      />
      <ReportColumns>
        <div>
          <SectionTitle>Top products</SectionTitle>
          <TopList rows={summary.top_products.map((p) => ({ name: p.product, revenue: p.revenue }))} label="Top products by revenue" />
        </div>
        <div>
          <SectionTitle>Top customers</SectionTitle>
          <TopList rows={summary.top_customers.map((c) => ({ name: c.customer, revenue: c.revenue }))} label="Top customers by revenue" />
        </div>
      </ReportColumns>
    </>
  );
}

function TopList({ rows, label }: { rows: { name: string; revenue: number }[]; label: string }) {
  if (rows.length === 0) return <p className="sr-muted">None in this period.</p>;
  return <RankedBars label={label} points={rows.map((row) => ({ key: row.name, label: row.name, value: row.revenue }))} />;
}
