import { z } from "zod";
import type { Tx } from "./tenant";

// Each company's settings (migration 0007), read and written inside that
// company's own transaction (forTenant), so row-level security applies.
// $1 is always the caller's company, added by tx.queryForCompany.

/** One schema for the stored settings: the TypeScript type, the check on what comes back from Postgres or KV, and the tool's output. */
export const CompanySettings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code, such as PKR, USD or EUR."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the fiscal year starts: 1 (January) to 12 (December)."),
  sales_threshold: z.number().min(0).describe("Orders at or above this amount, in the company's currency, count as large sales."),
  monthly_sales_target: z
    .number()
    .positive()
    .nullable()
    // A copy cached in KV before step 15 has no target: read it as "none"
    // rather than refusing it (it expires within 5 minutes anyway).
    .default(null)
    .describe("The monthly sales total, in the company's currency, that triggers the sales.threshold_reached event; null for none."),
  updated_at: z.string().describe("When the settings last changed, as an ISO 8601 timestamp."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** The fields an admin can change; every one is optional in an update. */
export type SettingsChange = Partial<Omit<CompanySettings, "updated_at" | "monthly_sales_target">> & {
  /** A new monthly sales target; 0 removes it (no target, no event). Undefined keeps it. */
  monthly_sales_target?: number;
};

/** The company has no settings yet and the change doesn't give all three. Recoverable: the model can ask for the rest. */
export class SettingsIncomplete extends Error {
  constructor(readonly missing: string[]) {
    super(`Missing: ${missing.join(", ")}`);
  }
}

const COLUMNS = `currency, fiscal_year_start_month::int as fiscal_year_start_month,
                 sales_threshold::float8 as sales_threshold,
                 monthly_sales_target::float8 as monthly_sales_target,
                 to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at`;

/** The company's settings, or null if it has never saved any. */
export async function readSettings(tx: Tx): Promise<CompanySettings | null> {
  const [row] = await tx.queryForCompany(`select ${COLUMNS} from company_settings where org_id = $1`);
  return row ? CompanySettings.parse(row) : null;
}

/**
 * Changes the given fields and keeps the rest. The first time, all three are
 * needed: there is no default to fill a gap with (book lesson 19.11).
 */
export async function writeSettings(tx: Tx, change: SettingsChange, updatedBy: string): Promise<CompanySettings> {
  const params = [
    change.currency ?? null,
    change.fiscal_year_start_month ?? null,
    change.sales_threshold ?? null,
    updatedBy,
    change.monthly_sales_target ?? null,
  ];

  const [updated] = await tx.queryForCompany(
    `update company_settings
        set currency                = coalesce($2, currency),
            fiscal_year_start_month = coalesce($3::smallint, fiscal_year_start_month),
            sales_threshold         = coalesce($4::numeric, sales_threshold),
            -- null keeps the target; 0 removes it.
            monthly_sales_target    = case when $6::numeric is null then monthly_sales_target else nullif($6::numeric, 0) end,
            updated_by = $5, updated_at = now()
      where org_id = $1
      returning ${COLUMNS}`,
    params,
  );
  if (updated) return CompanySettings.parse(updated);

  const missing = (["currency", "fiscal_year_start_month", "sales_threshold"] as const).filter((field) => change[field] === undefined);
  if (missing.length > 0) throw new SettingsIncomplete(missing);

  const [inserted] = await tx.queryForCompany(
    `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, monthly_sales_target)
     values ($1, $2, $3, $4, $5, nullif($6::numeric, 0))
     returning ${COLUMNS}`,
    params,
  );
  return CompanySettings.parse(inserted);
}
