import type { ToolName } from "../auth/scopes";
import { planImport } from "../import/plan";
import { ImportKind } from "../schemas/imports";
import type { Usage } from "./plans";

/**
 * What one call of each tool uses of the company's monthly allowance (step 20).
 * Every tool must have an entry: enforcePlan (./enforce.ts) refuses to
 * register a tool without one, so a new tool can't slip in unmetered, the
 * same way TOOL_SCOPES works for scopes.
 *
 * - calls: every tool call that does work, by the model or by a widget.
 * - import_rows: the lines of a bulk import, counted from the CSV itself
 *   (start_import, the Queues extra).
 *
 * {} means always free and never counted: the tools a company needs to see
 * and fix its plan, even when it has used everything.
 */
type Meterer = Usage | ((args: Record<string, unknown>) => Usage);

const ONE_CALL: Usage = { calls: 1 };

export const TOOL_METERS = {
  // Always free: who am I, which plan, and how to change it.
  whoami: {},
  list_my_companies: {},
  get_my_plan: {},
  change_plan: {},

  // Look-ups.
  get_company_settings: ONE_CALL,
  list_recent_events: ONE_CALL,
  list_company_members: ONE_CALL,
  list_stock: ONE_CALL,
  get_product: ONE_CALL,
  list_suppliers: ONE_CALL,
  get_supplier: ONE_CALL,
  list_purchase_orders: ONE_CALL,
  get_purchase_order: ONE_CALL,
  suggest_reorders: ONE_CALL,
  get_inventory_dashboard: ONE_CALL,
  get_import_status: ONE_CALL,
  get_reorder_playbook: ONE_CALL,

  // Changes.
  invite_member: ONE_CALL,
  remove_member: ONE_CALL,
  update_company_settings: ONE_CALL,
  update_company_playbook: ONE_CALL,
  record_stock_movement: ONE_CALL,
  create_purchase_order: ONE_CALL,
  submit_purchase_order: ONE_CALL,
  approve_purchase_order: ONE_CALL,
  cancel_purchase_order: ONE_CALL,
  receive_purchase_order: ONE_CALL,
  upsert_product: ONE_CALL,
  upsert_supplier: ONE_CALL,
  archive_product: ONE_CALL,
  // Counted from the CSV itself, before anything is queued, so a Free company
  // (no imported rows) is refused before the user is even asked to confirm.
  start_import: (args) => {
    const kind = ImportKind.safeParse(args.kind);
    const planned = kind.success && typeof args.csv === "string" ? planImport(kind.data, args.csv) : null;
    return planned?.ok ? { calls: 1, import_rows: planned.plan.rows } : ONE_CALL;
  },
} as const satisfies Record<ToolName, Meterer>;
/** What this call of `tool` uses, or undefined if the tool has no entry. */
export function usageFor(tool: string, args: Record<string, unknown>): Usage | undefined {
  const meterer = (TOOL_METERS as Record<string, Meterer>)[tool];
  if (meterer === undefined) return undefined;
  return typeof meterer === "function" ? meterer(args) : meterer;
}
