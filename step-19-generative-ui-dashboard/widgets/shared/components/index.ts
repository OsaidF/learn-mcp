// The Stockroom widget library: the small set of parts every widget (and,
// from step 19, the dashboard) is built from, so the model's choices always
// come out looking like one product.
//
//   Panel        the frame: title, subtitle, controls on the right
//   KpiCards     headline numbers, each with an optional change
//   DataTable    sortable rows, scrolling, an optional action per row
//   ColumnChart  change over time (projected points dashed)
//   RankedBars   biggest first, with "the rest" added up
//   Field, FieldRow, Notice, FormFooter   forms that save through a tool
//   Report, StatusChip, ProgressBar       long-running work and its result
//
// The same rules hold for every part:
// - Values arrive as numbers or strings with a `format` (money, count,
//   percent, date, text, mono), never as preformatted HTML, and React renders
//   them as text, so stored text can't become page code (step 16).
// - Containers take `title` and `subtitle`; data parts take a `label` that
//   names them for screen readers.
// - Colours, fonts and radii come only from the --sr-* variables
//   (../styles.css), which follow the host's theme; the one data colour is
//   --sr-series.
// - No part calls the server. A widget does that (app.callServerTool through
//   the host, as the signed-in user) and hands the parts the result.
import "./components.css";

export { ColumnChart, ChartTable, RankedBars, Segmented, type ChartPoint, type ChartProps } from "./Chart";
export { DataTable, type Column, type DataTableProps, type Sort, type SortDirection } from "./DataTable";
export { Field, FieldRow, FormFooter, Notice } from "./Form";
export { KpiCards, type Kpi, type KpiCardsProps } from "./KpiCards";
export { Panel, StatusMessage, ToolResultGate, type PanelProps } from "./Panel";
export { ProgressBar, Report, ReportColumns, SectionTitle, StatusChip, type StatusTone } from "./Report";
