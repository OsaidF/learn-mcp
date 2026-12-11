import { type ReactNode, useMemo, useState } from "react";
import { formatValue, type ValueFormat } from "../format";

// A sortable table of rows the server returned: orders, a fixed question's
// answer, a report's months. Long tables scroll inside the widget with the
// header row kept in view. Every cell is rendered by React as text, never as
// HTML, so stored text (customer names, notes) can't become page code (step 16).

export type Column<Row> = {
  /** Stable id of the column (also the default field to read from the row). */
  key: string;
  label: string;
  /** How the value is shown; numbers ("money", "count", "percent") align right. */
  format?: ValueFormat;
  /** The value to show and sort by. Defaults to row[key]. */
  value?: (row: Row) => string | number | null;
  /** Custom content for the cell (a note under a name, a spark bar). Sorting still uses value. */
  render?: (row: Row) => ReactNode;
  /** Default true. */
  sortable?: boolean;
  /** Direction the first click sorts in. Default: descending for numbers and dates, ascending for text. */
  firstDirection?: SortDirection;
  /** Hide on narrow hosts (a phone, a side panel). */
  narrowHidden?: boolean;
};

export type SortDirection = "asc" | "desc";
export type Sort = { key: string; direction: SortDirection };

export type DataTableProps<Row> = {
  columns: Column<Row>[];
  rows: Row[];
  /** A stable, unique key per row (an order number, a month). */
  rowKey: (row: Row, index: number) => string;
  /** Names the table for screen readers, and shows above it when visible is set. */
  caption: string;
  showCaption?: boolean;
  /** The starting sort. Leave out to keep the server's order until the user sorts. */
  initialSort?: Sort;
  /** How rows that tie on the sorted column are ordered (e.g. newest first). */
  tieBreak?: (a: Row, b: Row) => number;
  /** One button per row, e.g. "Ask" about an order. */
  rowAction?: { text: string; label: (row: Row) => string; onClick: (row: Row) => void };
  /** Shown instead of the table when there are no rows. */
  empty?: ReactNode;
  /** Scroll inside the widget past about 12 rows (default true). */
  scroll?: boolean;
  /** Smaller padding, for tables inside a report or a dashboard panel. */
  compact?: boolean;
};

const NUMERIC: ValueFormat[] = ["money", "count", "percent"];

/** A cell's value: the column's own reader, or the row's field named by the column key. */
function valueOf<Row>(column: Column<Row>, row: Row): string | number | null {
  if (column.value) return column.value(row);
  const value = (row as Record<string, unknown>)[column.key];
  return typeof value === "string" || typeof value === "number" ? value : null;
}

export function DataTable<Row>({
  columns,
  rows,
  rowKey,
  caption,
  showCaption,
  initialSort,
  tieBreak,
  rowAction,
  empty,
  scroll = true,
  compact,
}: DataTableProps<Row>) {
  const [sort, setSort] = useState<Sort | undefined>(initialSort);
  const sorted = useMemo(() => {
    const column = sort && columns.find((c) => c.key === sort.key);
    if (!sort || !column) return rows;
    const sign = sort.direction === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = valueOf(column, a);
      const y = valueOf(column, b);
      const order =
        x === null ? (y === null ? 0 : 1) : y === null ? -1 : typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return order !== 0 ? order * sign : (tieBreak?.(a, b) ?? 0);
    });
  }, [rows, sort, columns, tieBreak]);

  if (rows.length === 0 && empty) return <>{empty}</>;

  function toggle(column: Column<Row>) {
    setSort((current) =>
      current?.key === column.key
        ? { key: column.key, direction: current.direction === "asc" ? "desc" : "asc" }
        : { key: column.key, direction: column.firstDirection ?? (column.format && (NUMERIC.includes(column.format) || column.format === "date") ? "desc" : "asc") },
    );
  }

  const cellClass = (column: Column<Row>) =>
    [
      column.format && NUMERIC.includes(column.format) ? "num" : "",
      column.format === "mono" ? "mono" : "",
      column.format === "date" ? "nowrap" : "",
      column.narrowHidden ? "narrow-hidden" : "",
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div className={[scroll ? "sr-table-scroll" : "", "sr-table-wrap"].join(" ")}>
      <table className={`sr-table${compact ? " compact" : ""}`}>
        <caption className={showCaption ? "sr-muted" : "visually-hidden"}>{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={cellClass(column)}
                aria-sort={sort?.key === column.key ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}
              >
                {column.sortable === false ? (
                  column.label
                ) : (
                  <button type="button" className="sr-sort" onClick={() => toggle(column)}>
                    {column.label}
                    <span aria-hidden="true">{sort?.key === column.key ? (sort.direction === "asc" ? " ▲" : " ▼") : ""}</span>
                  </button>
                )}
              </th>
            ))}
            {rowAction ? (
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, index) => (
            <tr key={rowKey(row, index)}>
              {columns.map((column) => (
                <td key={column.key} className={cellClass(column)}>
                  {column.render ? column.render(row) : formatValue(valueOf(column, row), column.format)}
                </td>
              ))}
              {rowAction ? (
                <td>
                  <button type="button" className="sr-button sr-button--small" onClick={() => rowAction.onClick(row)} aria-label={rowAction.label(row)}>
                    {rowAction.text}
                  </button>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
