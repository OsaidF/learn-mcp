import type { ToolName } from "../auth/scopes";
import { planImport } from "../import/plan";
import type { Usage } from "./plans";

/**
 * What one call of each tool uses of the company's monthly allowance (step 20).
 * Every tool must have an entry: enforcePlan (./enforce.ts) refuses to
 * register a tool without one, so a new tool can't slip in unmetered, the
 * same way TOOL_SCOPES works for scopes.
 *
 * - calls: every tool call that does work, by the model or by a widget.
 * - searches: the tools that embed text with Workers AI (a cost per call).
 * - reports: a sales report run (a Cloudflare Workflow reading the whole period).
 * - import_rows: the lines of a bulk import, counted from the CSV itself.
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
  describe_schema: ONE_CALL,
  compare_designs: ONE_CALL,
  answer_business_question: ONE_CALL,
  get_sales_summary: ONE_CALL,
  show_sales_dashboard: ONE_CALL,
  list_orders: ONE_CALL,
  list_recent_events: ONE_CALL,
  get_import_status: ONE_CALL,
  get_report_status: ONE_CALL,
  view_draft: ONE_CALL,
  open_order_form: ONE_CALL,
  list_company_members: ONE_CALL,

  // Workers AI on every call.
  search_sales_policy: { calls: 1, searches: 1 },
  find_products: { calls: 1, searches: 1 },
  add_policy_document: { calls: 1, searches: 1 },

  // Changes.
  create_order: ONE_CALL,
  add_to_draft: ONE_CALL,
  clear_draft: ONE_CALL,
  submit_draft: ONE_CALL,
  invite_member: ONE_CALL,
  remove_member: ONE_CALL,
  update_company_settings: ONE_CALL,
  update_company_playbook: ONE_CALL,
  approve_report: ONE_CALL,

  // The heavy ones.
  start_sales_report: { calls: 1, reports: 1 },
  generate_sales_report: { calls: 1, reports: 1 },
  // As many rows as the CSV holds. A CSV that can't be read counts as one
  // call: the tool refuses it before doing anything, and the call is given back.
  bulk_import_orders: (args) => {
    const planned = typeof args.csv === "string" ? planImport(args.csv) : null;
    return planned?.ok ? { calls: 1, import_rows: planned.plan.rows } : ONE_CALL;
  },
} as const satisfies Record<ToolName, Meterer>;

/** What this call of `tool` uses, or undefined if the tool has no entry. */
export function usageFor(tool: string, args: Record<string, unknown>): Usage | undefined {
  const meterer = (TOOL_METERS as Record<string, Meterer>)[tool];
  if (meterer === undefined) return undefined;
  return typeof meterer === "function" ? meterer(args) : meterer;
}
