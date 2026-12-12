import { z } from "zod";
import type { Tx } from "./tenant";

// Each company's settings (migration 0003), read and written inside that
// company's own transaction (forTenant), so row-level security applies.
// $1 is always the caller's company, added by tx.queryForCompany.

/** One schema for the stored settings: the TypeScript type, the check on what comes back from Postgres or KV, and the tool's output. */
export const CompanySettings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code, such as PKR, USD or EUR."),
  timezone: z.string().min(1).max(64).describe("The company's IANA time zone, such as Asia/Karachi. Dates in reports follow it."),
  adjustment_threshold: z
    .number()
    .int()
    .min(0)
    .describe("A stock adjustment of more than this many units (up or down) needs a manager."),
  updated_at: z.string().describe("When the settings last changed, as an ISO 8601 timestamp."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** The fields the owner can change; every one is optional in an update. */
export type SettingsChange = Partial<Omit<CompanySettings, "updated_at">>;

/** The fields a company must give the first time: there is no safe default for them. */
const REQUIRED_FIRST_TIME = ["currency", "adjustment_threshold"] as const;

/** The company has no settings yet and the change doesn't give the required ones. Recoverable: the model can ask for the rest. */
export class SettingsIncomplete extends Error {
  constructor(readonly missing: string[]) {
    super(`Missing: ${missing.join(", ")}`);
  }
}

const COLUMNS = `currency, timezone, adjustment_threshold,
                 to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at`;

/** The company's settings, or null if it has never saved any. */
export async function readSettings(tx: Tx): Promise<CompanySettings | null> {
  const [row] = await tx.queryForCompany(`select ${COLUMNS} from company_settings where org_id = $1`);
  return row ? CompanySettings.parse(row) : null;
}

/**
 * Changes the given fields and keeps the rest. The first time, currency and
 * the adjustment threshold are needed: there is no default to fill a gap with
 * (book lesson 19.11). The time zone defaults to UTC.
 */
export async function writeSettings(tx: Tx, change: SettingsChange, updatedBy: string): Promise<CompanySettings> {
  const params = [change.currency ?? null, change.timezone ?? null, change.adjustment_threshold ?? null, updatedBy];

  const [updated] = await tx.queryForCompany(
    `update company_settings
        set currency             = coalesce($2, currency),
            timezone             = coalesce($3, timezone),
            adjustment_threshold = coalesce($4::integer, adjustment_threshold),
            updated_by = $5, updated_at = now()
      where org_id = $1
      returning ${COLUMNS}`,
    params,
  );
  if (updated) return CompanySettings.parse(updated);

  const missing = REQUIRED_FIRST_TIME.filter((field) => change[field] === undefined);
  if (missing.length > 0) throw new SettingsIncomplete([...missing]);

  const [inserted] = await tx.queryForCompany(
    `insert into company_settings (org_id, currency, timezone, adjustment_threshold, updated_by)
     values ($1, $2, coalesce($3, 'UTC'), $4, $5)
     returning ${COLUMNS}`,
    params,
  );
  return CompanySettings.parse(inserted);
}
