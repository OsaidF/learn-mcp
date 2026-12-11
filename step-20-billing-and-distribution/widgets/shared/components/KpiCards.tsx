import { formatChange, formatValue, type ValueFormat } from "../format";

// KPI cards: a row of headline numbers, each with an optional change against
// an earlier period. For "how did we do?", a report's totals, or progress
// against a target. Words and arrows carry the change; colour only supports it.

export type Kpi = {
  label: string;
  value: number | null;
  format: Extract<ValueFormat, "money" | "count" | "percent">;
  /** Change against the comparison period as a fraction (0.12 = up 12%), or null when there's nothing to compare. */
  change?: number | null;
  /** What the change is against, e.g. "vs Q3". */
  changeLabel?: string;
  /** One muted line under the value, e.g. "of 50,000 target". */
  hint?: string;
};

export type KpiCardsProps = {
  items: Kpi[];
  /** Names the group for screen readers, e.g. "Sales totals". */
  label: string;
};

export function KpiCards({ items, label }: KpiCardsProps) {
  return (
    <dl className="sr-kpis" aria-label={label}>
      {items.map((kpi) => (
        <div className="sr-kpi" key={kpi.label}>
          <dt>{kpi.label}</dt>
          <dd className="sr-kpi-value">{formatValue(kpi.value, kpi.format)}</dd>
          {kpi.change !== undefined && kpi.change !== null ? (
            <dd className={`sr-kpi-change ${kpi.change > 0 ? "up" : kpi.change < 0 ? "down" : ""}`}>
              {formatChange(kpi.change)}
              {kpi.changeLabel ? ` ${kpi.changeLabel}` : ""}
            </dd>
          ) : null}
          {kpi.hint ? <dd className="sr-muted">{kpi.hint}</dd> : null}
        </div>
      ))}
    </dl>
  );
}
