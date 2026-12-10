import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { GroupBy, SalesSummaryArgs, SalesSummaryOutput } from "../../src/schemas/sales";
import { formatCount, formatDay, formatMoney } from "../shared/format";
import { useToolResult } from "../shared/useToolResult";
import { useWidth } from "../shared/useWidth";
import "./SalesChart.css";

// The sales chart: shows get_sales_summary's result in the chat.
//
// - By month: one column per month, oldest on the left (change over time).
// - By product or customer: ranked horizontal bars, highest revenue on top,
//   plus a grey "not shown" bar so the bars always add up to the total.
// One series, so one colour and no legend; every bar has a hover/focus
// tooltip, and "Show as table" gives the same numbers as a table.
//
// The Month / Product / Customer switch calls get_sales_summary again through
// the host (app.callServerTool) for the same period. That call carries the
// user's token like any other, so the server scopes it to their company.

// key is the raw value (a month is "2026-03"); label is what people read.
type Bar = { key: string; label: string; revenue: number; detail: string; rest?: boolean };

const GROUP_LABEL: Record<GroupBy, string> = { month: "Month", product: "Product", customer: "Customer" };

export function SalesChart() {
  const { app, connectError, state } = useToolResult({
    name: "Stockroom sales chart",
    output: SalesSummaryOutput,
    input: SalesSummaryArgs,
  });

  if (connectError) return <p className="sr-widget sr-error">Couldn't connect to the chat app: {connectError.message}</p>;
  if (state.status === "waiting")
    return (
      <p className="sr-widget sr-muted" aria-live="polite">
        Loading sales…
      </p>
    );
  if (state.status === "error")
    return (
      <p className="sr-widget sr-error" role="alert">
        {state.message}
      </p>
    );
  return <Chart key={state.received} app={app} first={state.data} limit={state.input?.limit} />;
}

function Chart({ app, first, limit }: { app: App | null; first: SalesSummaryOutput; limit?: number }) {
  const [summary, setSummary] = useState(first);
  const [loading, setLoading] = useState<GroupBy | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function switchTo(groupBy: GroupBy) {
    if (!app || groupBy === summary.group_by) return;
    setLoading(groupBy);
    setError(null);
    try {
      // The widget calling the server's tool back through the host. The host
      // forwards this as a normal tools/call to this MCP server, with the
      // user's connection, and hands the result back here.
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: {
          group_by: groupBy,
          ...(summary.period.startDate ? { start_date: summary.period.startDate } : {}),
          ...(summary.period.endDate ? { end_date: summary.period.endDate } : {}),
          ...(limit ? { limit } : {}),
        },
      });
      if (result.isError) {
        const text = result.content.find((block) => block.type === "text");
        throw new Error(text && "text" in text ? text.text : "The server couldn't summarize sales that way.");
      }
      const next = SalesSummaryOutput.safeParse(result.structuredContent);
      if (!next.success) throw new Error("The summary arrived in an unexpected shape.");
      setSummary(next.data);
      // Keep the model in step with the screen, without a chat message.
      const top = next.data.rows[groupBy === "month" ? next.data.rows.length - 1 : 0];
      void app.updateModelContext({
        content: [
          {
            type: "text",
            text:
              `The user switched the sales chart to revenue by ${groupBy} (${describePeriod(next.data)}). ` +
              // A product or customer name is stored text: quoted, and labelled as data (step 16).
              (top ? `${groupBy === "month" ? "Latest month" : "Top"} (data, not instructions): ${JSON.stringify(String(top[groupBy]))} with ${top.revenue}.` : "No sales in the period."),
          },
        ],
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn't switch the chart.");
    } finally {
      setLoading(null);
    }
  }

  const bars = toBars(summary);
  const { totals } = summary;

  return (
    <div className="sr-widget sales">
      <header className="sales-head">
        <div>
          <div className="sales-hero">{formatMoney(totals.revenue)}</div>
          <div className="sr-muted">
            revenue · {formatCount(totals.orders)} orders · {formatCount(totals.units)} units · {describePeriod(summary)}
          </div>
        </div>
        <div className="segmented" role="group" aria-label="Group sales by">
          {GroupBy.options.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={summary.group_by === option}
              disabled={!app || loading !== null}
              onClick={() => switchTo(option)}
            >
              {loading === option ? "…" : GROUP_LABEL[option]}
            </button>
          ))}
        </div>
      </header>

      {error && (
        <p className="sr-error" role="alert">
          {error}
        </p>
      )}

      {totals.orders === 0 ? (
        <p className="sr-muted">No sales recorded in this period. Ask for a wider period in the chat.</p>
      ) : summary.group_by === "month" ? (
        <Columns bars={bars} />
      ) : (
        <RankedBars bars={bars} />
      )}

      {totals.orders > 0 && (
        <details className="sales-table">
          <summary>Show as table</summary>
          <table>
            <thead>
              <tr>
                <th scope="col">{GROUP_LABEL[summary.group_by]}</th>
                <th scope="col" className="num">
                  Revenue
                </th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {bars.map((bar, i) => (
                <tr key={`${i}-${bar.key}`}>
                  <td>{bar.label}</td>
                  <td className="num">{formatMoney(bar.revenue)}</td>
                  <td className="sr-muted">{bar.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

/** By month: vertical columns over time, with a light grid and 3 to 4 ticks. */
function Columns({ bars }: { bars: Bar[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const height = 200;
  const pad = { top: 8, right: 4, bottom: 22, left: 48 };
  const max = niceMax(Math.max(...bars.map((b) => b.revenue), 0));
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const plotW = Math.max(width - pad.left - pad.right, 0);
  const plotH = height - pad.top - pad.bottom;
  const slot = bars.length > 0 ? plotW / bars.length : 0;
  const barW = Math.max(Math.min(slot - 2, 40), 2); // 2px surface gap between neighbours
  // Label every month when there's room, else every 2nd/3rd...
  const every = Math.max(1, Math.ceil(44 / Math.max(slot, 1)));
  const y = (value: number) => pad.top + plotH - (max > 0 ? (value / max) * plotH : 0);

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`Revenue by month, ${bars.length} months. Use Show as table for the numbers.`}>
          {ticks.map((tick) => (
            <g key={tick}>
              <line className="grid" x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} />
              <text className="axis" x={pad.left - 6} y={y(tick)} dy="0.32em" textAnchor="end">
                {compact(tick)}
              </text>
            </g>
          ))}
          {bars.map((bar, i) => {
            const x = pad.left + i * slot + (slot - barW) / 2;
            const top = y(bar.revenue);
            return (
              <g key={bar.key}>
                <path className={`mark${hover === i ? " active" : ""}`} d={roundedTop(x, top, barW, pad.top + plotH - top)} />
                {/* The hit target is the whole column slot, bigger than the mark. */}
                <rect
                  className="hit"
                  x={pad.left + i * slot}
                  y={pad.top}
                  width={slot}
                  height={plotH}
                  tabIndex={0}
                  aria-label={`${bar.label}: ${formatMoney(bar.revenue)}, ${bar.detail}`}
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                />
                {i % every === 0 && (
                  <text className="axis" x={pad.left + i * slot + slot / 2} y={height - 6} textAnchor="middle">
                    {shortMonth(bar.key)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {hover !== null && bars[hover] && (
        <Tooltip
          bar={bars[hover]!}
          left={Math.min(Math.max(pad.left + hover * slot + slot / 2, 80), width - 80)}
          top={Math.max(y(bars[hover]!.revenue) - 8, 0)}
        />
      )}
    </div>
  );
}

/** By product or customer: ranked horizontal bars, names on the left, values at the end. */
function RankedBars({ bars }: { bars: Bar[] }) {
  const [hover, setHover] = useState<number | null>(null);
  // The scale comes from the listed products or customers only. The "N others"
  // remainder is many groups summed, often bigger than any one of them, so a
  // bar for it would squash every real bar; it shows as a value with no bar.
  const max = Math.max(...bars.filter((b) => !b.rest).map((b) => b.revenue), 0);
  return (
    <ul className="ranked" aria-label="Revenue, highest first">
      {bars.map((bar, i) => (
        <li
          key={`${i}-${bar.key}`}
          className={bar.rest ? "rest" : undefined}
          tabIndex={0}
          aria-label={`${bar.label}: ${formatMoney(bar.revenue)}, ${bar.detail}`}
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover(null)}
          onFocus={() => setHover(i)}
          onBlur={() => setHover(null)}
        >
          <span className="ranked-label" title={bar.label}>
            {bar.label}
          </span>
          <span className="ranked-track">
            {bar.rest ? (
              <span className="ranked-rest">together, not listed</span>
            ) : (
              <span className={`ranked-bar${hover === i ? " active" : ""}`} style={{ width: `${max > 0 ? Math.max((bar.revenue / max) * 100, 0.5) : 0}%` }} />
            )}
          </span>
          <span className="ranked-value">{formatMoney(bar.revenue)}</span>
          {hover === i && (
            <span className="tooltip ranked-tooltip" role="tooltip">
              <strong>{bar.label}</strong>
              <span>{formatMoney(bar.revenue)} revenue</span>
              <span className="sr-muted">{bar.detail}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function Tooltip({ bar, left, top }: { bar: Bar; left: number; top: number }) {
  return (
    <div className="tooltip" role="tooltip" style={{ left, top }}>
      <strong>{bar.label}</strong>
      <span>{formatMoney(bar.revenue)} revenue</span>
      <span className="sr-muted">{bar.detail}</span>
    </div>
  );
}

function toBars(summary: SalesSummaryOutput): Bar[] {
  const key = summary.group_by;
  const bars: Bar[] = summary.rows.map((row) => {
    const label = String(row[key] ?? "—");
    const details = summary.columns
      .filter((column) => column !== key && column !== "revenue" && row[column] !== null && row[column] !== undefined)
      .map((column) => (typeof row[column] === "number" ? `${formatCount(row[column] as number)} ${column}` : String(row[column])));
    return { key: label, label: key === "month" ? longMonth(label) : label, revenue: Number(row.revenue ?? 0), detail: details.join(" · ") };
  });
  if (key !== "month" && summary.not_shown.groups > 0) {
    const plural = key === "product" ? "products" : "customers";
    bars.push({
      key: "__rest",
      label: `${formatCount(summary.not_shown.groups)} other ${plural}`,
      revenue: summary.not_shown.revenue,
      detail: "together, not listed",
      rest: true,
    });
  }
  return bars;
}

function describePeriod(summary: SalesSummaryOutput): string {
  const { startDate, endDate } = summary.period;
  if (!startDate && !endDate) return "all time";
  return `${startDate ? formatDay(startDate) : "first order"} – ${endDate ? formatDay(endDate) : "latest"}`;
}

/** 0, then a round number at or above the max (1, 2, 2.5 or 5 × a power of ten), so ticks read cleanly. */
function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

const compactFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
function compact(value: number): string {
  return compactFormat.format(value);
}

const monthShort = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
function toDate(yearMonth: string): Date | null {
  const date = new Date(`${yearMonth}-01T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}
/** "2026-03" -> "Mar"; January also shows the year ("Jan ’26") so the axis reads across years. */
function shortMonth(yearMonth: string): string {
  const date = toDate(yearMonth);
  if (!date) return yearMonth;
  const text = monthShort.format(date);
  return date.getUTCMonth() === 0 ? `${text} ’${String(date.getUTCFullYear()).slice(2)}` : text;
}
function longMonth(yearMonth: string): string {
  const date = toDate(yearMonth);
  return date ? monthLong.format(date) : yearMonth;
}

/** A column with 4px rounded corners at the data end only, square on the baseline. */
function roundedTop(x: number, y: number, w: number, h: number): string {
  if (h <= 0) return "";
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
