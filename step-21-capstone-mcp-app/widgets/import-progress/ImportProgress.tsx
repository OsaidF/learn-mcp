import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { type ImportReport, ImportStarted, ImportStatusOutput } from "../../src/schemas/imports";
import { DataTable, KpiCards, ProgressBar, Report, StatusMessage, type StatusTone, ToolResultGate } from "../shared/components";
import { errorText, formatCount } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// Import progress (the Queues extra): shows a CSV import running on the
// queue, from start_import's answer or get_import_status's report, built from
// the library's Report, ProgressBar, KpiCards and DataTable. While an import
// is still running, the widget asks get_import_status again through the host
// (app.callServerTool) every few seconds, with the same import_id. That call
// carries the user's own connection, so the server shows only the user's own
// imports, as in chat.

const POLL_MS = 4_000;
/** Stop refreshing after this long; the user can ask in the chat instead. */
const GIVE_UP_MS = 10 * 60_000;

const STATUS: Record<ImportReport["status"], { text: string; tone: StatusTone }> = {
  queued: { text: "Queued", tone: "neutral" },
  running: { text: "Importing", tone: "neutral" },
  done: { text: "Done", tone: "good" },
  done_with_errors: { text: "Done, with failed rows", tone: "danger" },
  refused: { text: "Refused", tone: "danger" },
  failed: { text: "Failed", tone: "danger" },
};

const KIND_TEXT: Record<ImportReport["kind"], string> = { price_list: "Price list import", stock_count: "Stock count import" };

/** start_import's answer, as the first report of a queued import: the widget then follows it. */
function queued(started: ImportStarted): ImportStatusOutput {
  return {
    imports: [
      {
        import_id: started.import_id,
        kind: started.kind,
        file_name: null,
        status: started.status,
        finished: false,
        reason: null,
        rows_total: started.rows,
        rows_imported: 0,
        rows_failed: 0,
        batches_done: 0,
        batches_total: started.batches,
        created_at: "",
        finished_at: null,
        failures: [],
        failure_reasons: [],
      },
    ],
  };
}

const Result = z.union([ImportStatusOutput, ImportStarted.transform(queued)]);

export function ImportProgress() {
  const { app, connectError, state } = useToolResult({ name: "Stockroom import progress", output: Result });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading the import…">
      {(data, received) =>
        data.imports.length === 0 ? (
          <StatusMessage kind="empty">You have no imports yet.</StatusMessage>
        ) : (
          // One card per import; only the newest follows itself.
          data.imports.map((report, i) => <Follow key={`${received}-${report.import_id}`} app={app} first={report} follow={i === 0} />)
        )
      }
    </ToolResultGate>
  );
}

function Follow({ app, first, follow }: { app: App | null; first: ImportReport; follow: boolean }) {
  const [report, setReport] = useState(first);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!app || !follow || first.finished) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const began = Date.now();
    async function check() {
      try {
        const result = await app!.callServerTool({ name: "get_import_status", arguments: { import_id: first.import_id } });
        if (result.isError) throw new Error(errorText(result, "The import's progress couldn't be read."));
        const parsed = ImportStatusOutput.safeParse(result.structuredContent);
        const next = parsed.success ? parsed.data.imports[0] : undefined;
        if (!next) throw new Error("The import's progress arrived in an unexpected shape.");
        if (stopped) return;
        setReport(next);
        setProblem(null);
        if (next.finished) return;
      } catch (error) {
        if (stopped) return;
        setProblem(error instanceof Error ? error.message : String(error));
      }
      if (Date.now() - began > GIVE_UP_MS) {
        setProblem("Still running. Ask in the chat for the import's progress.");
        return;
      }
      timer = setTimeout(check, POLL_MS);
    }
    timer = setTimeout(check, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, follow, first]);

  const status = STATUS[report.status];
  const done = report.rows_imported + report.rows_failed;
  return (
    // The file name is stored text: React shows it as text, never as HTML (step 16).
    <Report title={`${KIND_TEXT[report.kind]}${report.file_name ? ` of ${report.file_name}` : ""}`} status={status.text} tone={status.tone}>
      {!report.finished && (
        <ProgressBar
          percent={report.batches_total > 0 ? (report.batches_done / report.batches_total) * 100 : null}
          label="Import progress"
          caption={`Batch ${formatCount(report.batches_done)} of ${formatCount(report.batches_total)}`}
        />
      )}
      <KpiCards
        label="Import rows"
        items={[
          { label: "Rows in the file", value: report.rows_total, format: "count" },
          { label: "Imported", value: report.rows_imported, format: "count" },
          { label: "Failed", value: report.rows_failed, format: "count", hint: done < report.rows_total ? `${formatCount(report.rows_total - done)} still to go` : undefined },
        ]}
      />
      {report.reason && <p className="sr-error">{report.reason}</p>}
      {problem && <p className="sr-error">{problem}</p>}
      {report.failures.length > 0 && (
        <DataTable
          caption={report.rows_failed > report.failures.length ? `First ${report.failures.length} of ${report.rows_failed} failed rows` : "Failed rows"}
          showCaption
          compact
          scroll={false}
          rows={report.failures}
          rowKey={(f) => String(f.row)}
          columns={[
            { key: "row", label: "Row", format: "count", firstDirection: "asc" },
            // Reasons quote CSV values: shown as text only.
            { key: "reason", label: "Why it failed" },
          ]}
        />
      )}
    </Report>
  );
}
