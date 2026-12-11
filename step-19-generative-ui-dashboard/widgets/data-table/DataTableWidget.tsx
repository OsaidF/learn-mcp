import { AnswerOutput, type AnswerCell } from "../../src/schemas/answer";
import { type Column, DataTable, Panel, StatusMessage, ToolResultGate } from "../shared/components";
import { describePeriod, formatValue, type ValueFormat } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";

// The answer table (step 19): shows answer_business_question's result, one
// of the fixed, reviewed questions, as a sortable DataTable from the widget
// library. Each question has its own columns, so the widget works out each
// column's format from its name and values, and draws a thin bar beside the
// main money column so the biggest rows stand out. It makes no calls.

type Row = Record<string, AnswerCell>;

const MONEY = /revenue|price|total|spent|value|amount/i;
const DATE = /date|_order$|^month$/i;

export function DataTableWidget() {
  const { connectError, state } = useToolResult({ name: "Stockroom answer table", output: AnswerOutput });
  return (
    <ToolResultGate connectError={connectError} state={state} loading="Loading the answer…">
      {(data, received) => <Answer key={received} data={data} />}
    </ToolResultGate>
  );
}

function Answer({ data }: { data: AnswerOutput }) {
  const period = describePeriod(data.period.startDate, data.period.endDate);
  if (data.rows.length === 0) {
    return <StatusMessage kind="empty">{data.title} ({period}): no sales recorded in this period. Try a wider period in the chat.</StatusMessage>;
  }
  const formats = Object.fromEntries(data.columns.map((c) => [c, formatOf(c, data.rows)]));
  // The bar goes beside the first money column, scaled to its largest value.
  const barColumn = data.columns.find((c) => formats[c] === "money");
  const max = barColumn ? Math.max(...data.rows.map((r) => (typeof r[barColumn] === "number" ? (r[barColumn] as number) : 0)), 0) : 0;

  const columns: Column<Row>[] = data.columns.map((key) => ({
    key,
    label: labelOf(key),
    format: formats[key],
    render:
      key === barColumn && max > 0
        ? (row) => (
            <>
              {formatValue(row[key] ?? null, "money")}
              <span className="sr-spark" aria-hidden="true" style={{ width: `${(Number(row[key] ?? 0) / max) * 100}%` }} />
            </>
          )
        : undefined,
  }));

  return (
    <Panel title={data.title} subtitle={`${period} · ${data.rows.length} row${data.rows.length === 1 ? "" : "s"}`}>
      <DataTable<Row> columns={columns} rows={data.rows} rowKey={(row, i) => `${i}-${String(row[data.columns[0]!] ?? "")}`} caption={data.title} />
    </Panel>
  );
}

/** How a column is shown: money and dates by name, whole numbers as counts, the rest as text. */
function formatOf(column: string, rows: Row[]): ValueFormat {
  const values = rows.map((r) => r[column]).filter((v) => v !== null && v !== undefined);
  if (values.length > 0 && values.every((v) => typeof v === "number")) {
    if (MONEY.test(column)) return "money";
    return values.every((v) => Number.isInteger(v)) ? "count" : "money";
  }
  if (DATE.test(column) && values.every((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v))) return "date";
  return "text";
}

/** "last_order_date" -> "Last order date". */
function labelOf(column: string): string {
  const words = column.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
