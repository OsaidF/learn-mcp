import { useState } from "react";
import { formatCompact, formatValue, type ValueFormat } from "../format";
import { useWidth } from "../useWidth";

// Charts for one series of numbers, in one colour (--sr-series), so they need
// no legend:
// - ColumnChart: change over time (months, days), oldest on the left. A point
//   marked projected (a forecast) is drawn as a dashed outline, not a solid
//   column, so a guess never looks like a fact.
// - RankedBars: who or what is biggest (products, customers, cities), highest
//   on top. A "rest" point (many others added up) shows its value with no bar,
//   because it would dwarf the real ones.
// Every point has a hover and keyboard-focus tooltip. Pair a chart with
// ChartTable so the same numbers are there as a table too.

export type ChartPoint = {
  /** Stable id: "2026-03", a product name. */
  key: string;
  /** What people read: "March 2026", the product name. */
  label: string;
  /** Short axis label for columns: "Mar". Defaults to label. */
  axisLabel?: string;
  value: number;
  /** One muted line in the tooltip and the table: "8 orders · 30 units". */
  detail?: string;
  /** Many others added up: shown with no bar. */
  rest?: boolean;
  /** A projection, not a recorded value: drawn dashed. */
  projected?: boolean;
};

export type ChartProps = {
  points: ChartPoint[];
  /** What the chart shows, for screen readers: "Revenue by month". */
  label: string;
  /** How values are shown in tooltips and labels. Default "money". */
  format?: Extract<ValueFormat, "money" | "count">;
};

/** Change over time: vertical columns, a light grid and four ticks. */
export function ColumnChart({ points, label, format = "money" }: ChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const height = 200;
  const pad = { top: 8, right: 4, bottom: 22, left: 48 };
  const max = niceMax(Math.max(...points.map((p) => p.value), 0));
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const plotW = Math.max(width - pad.left - pad.right, 0);
  const plotH = height - pad.top - pad.bottom;
  const slot = points.length > 0 ? plotW / points.length : 0;
  const barW = Math.max(Math.min(slot - 2, 40), 2); // a 2px gap between neighbours
  // Label every column when there's room, else every 2nd, 3rd, ...
  const every = Math.max(1, Math.ceil(44 / Math.max(slot, 1)));
  const y = (value: number) => pad.top + plotH - (max > 0 ? (value / max) * plotH : 0);
  const projected = points.some((p) => p.projected);

  return (
    <div className="sr-chart" ref={ref}>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`${label}, ${points.length} points${projected ? ", the dashed ones projected" : ""}. Use Show as table for the numbers.`}
        >
          {ticks.map((tick) => (
            <g key={tick}>
              <line className="sr-grid" x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} />
              <text className="sr-axis" x={pad.left - 6} y={y(tick)} dy="0.32em" textAnchor="end">
                {formatCompact(tick)}
              </text>
            </g>
          ))}
          {points.map((point, i) => {
            const x = pad.left + i * slot + (slot - barW) / 2;
            const top = y(point.value);
            const classes = ["sr-mark", hover === i ? "active" : "", point.projected ? "projected" : ""].filter(Boolean).join(" ");
            return (
              <g key={point.key}>
                <path className={classes} d={roundedTop(x, top, barW, pad.top + plotH - top)} />
                {/* The hit target is the whole column slot, bigger than the mark. */}
                <rect
                  className="sr-hit"
                  x={pad.left + i * slot}
                  y={pad.top}
                  width={slot}
                  height={plotH}
                  tabIndex={0}
                  aria-label={describe(point, format)}
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                />
                {i % every === 0 && (
                  <text className="sr-axis" x={pad.left + i * slot + slot / 2} y={height - 6} textAnchor="middle">
                    {point.axisLabel ?? point.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {hover !== null && points[hover] && (
        <Tooltip
          point={points[hover]!}
          format={format}
          style={{ left: Math.min(Math.max(pad.left + hover * slot + slot / 2, 80), width - 80), top: Math.max(y(points[hover]!.value) - 8, 0) }}
        />
      )}
    </div>
  );
}

/** Biggest first: horizontal bars, names on the left, values at the end. */
export function RankedBars({ points, label, format = "money" }: ChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  // The scale comes from the real points only (see "rest" above).
  const max = Math.max(...points.filter((p) => !p.rest).map((p) => p.value), 0);
  return (
    <ul className="sr-ranked" aria-label={`${label}, highest first`}>
      {points.map((point, i) => (
        <li
          key={`${i}-${point.key}`}
          className={point.rest ? "rest" : undefined}
          tabIndex={0}
          aria-label={describe(point, format)}
          onMouseEnter={() => setHover(i)}
          onMouseLeave={() => setHover(null)}
          onFocus={() => setHover(i)}
          onBlur={() => setHover(null)}
        >
          <span className="sr-ranked-label" title={point.label}>
            {point.label}
          </span>
          <span className="sr-ranked-track">
            {point.rest ? (
              <span className="sr-muted">together, not listed</span>
            ) : (
              <span
                className={`sr-ranked-bar${hover === i ? " active" : ""}`}
                style={{ width: `${max > 0 ? Math.max((point.value / max) * 100, 0.5) : 0}%` }}
              />
            )}
          </span>
          <span className="sr-ranked-value">{formatValue(point.value, format)}</span>
          {hover === i && <Tooltip point={point} format={format} below />}
        </li>
      ))}
    </ul>
  );
}

/** The same points as a table, folded away under "Show as table". */
export function ChartTable({ points, label, format = "money", groupLabel }: ChartProps & { groupLabel: string }) {
  return (
    <details className="sr-chart-table">
      <summary>Show as table</summary>
      <table className="sr-table compact">
        <caption className="visually-hidden">{label}</caption>
        <thead>
          <tr>
            <th scope="col">{groupLabel}</th>
            <th scope="col" className="num">
              {format === "money" ? "Revenue" : "Value"}
            </th>
            <th scope="col">Details</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point, i) => (
            <tr key={`${i}-${point.key}`}>
              <td>
                {point.label}
                {point.projected ? " (projected)" : ""}
              </td>
              <td className="num">{formatValue(point.value, format)}</td>
              <td className="sr-muted">{point.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** A row of mutually exclusive choices, such as Month / Product / Customer. */
export function Segmented<Value extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  busy,
}: {
  label: string;
  options: { value: Value; label: string }[];
  value: Value;
  onChange: (value: Value) => void;
  disabled?: boolean;
  /** The option being loaded, shown as "…". */
  busy?: Value | null;
}) {
  return (
    <div className="sr-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={disabled}
          onClick={() => option.value !== value && onChange(option.value)}
        >
          {busy === option.value ? "…" : option.label}
        </button>
      ))}
    </div>
  );
}

function Tooltip({ point, format, style, below }: { point: ChartPoint; format: ValueFormat; style?: React.CSSProperties; below?: boolean }) {
  return (
    <div className={`sr-tooltip${below ? " below" : ""}`} role="tooltip" style={style}>
      <strong>{point.label}</strong>
      <span>
        {formatValue(point.value, format)}
        {point.projected ? " (projected)" : ""}
      </span>
      {point.detail ? <span className="sr-muted">{point.detail}</span> : null}
    </div>
  );
}

function describe(point: ChartPoint, format: ValueFormat): string {
  return `${point.label}: ${formatValue(point.value, format)}${point.projected ? ", projected" : ""}${point.detail ? `, ${point.detail}` : ""}`;
}

/** A round number at or above the max (1, 2, 2.5 or 5 × a power of ten), so ticks read cleanly. */
function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

/** A column with 4px rounded corners at the data end only, square on the baseline. */
function roundedTop(x: number, y: number, w: number, h: number): string {
  if (h <= 0) return "";
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
