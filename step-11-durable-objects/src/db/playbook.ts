import { z } from "zod";
import type { Tx } from "./tenant";

// Each company's playbook (migration 0010), read and written inside that
// company's own transaction (forTenant), so row-level security applies.
// $1 is always the caller's company, added by tx.queryForCompany.

/**
 * One line of company-written text. It ends up quoted inside the
 * company-playbook skill, so it is kept to plain text that can't change the
 * skill's layout: one line, no control characters, no backticks (which could
 * close the quoted block) and no angle brackets (no HTML or tags).
 *
 * The control characters are spelled out as ranges (\x00-\x1F, \x7F-\x9F)
 * rather than the Unicode class \p{Cc}: this pattern is published in the
 * tool's JSON Schema, and clients check it with their own regex engines.
 * Python's, which ChatGPT uses, has no \p{...} classes, and ChatGPT refused
 * to connect while the schema contained one.
 */
export const PlaybookLine = z
  .string()
  .trim()
  .min(3)
  .max(200)
  .regex(/^[^\x00-\x1F\x7F-\x9F`<>]+$/, "Use one line of plain text: no line breaks, backticks or angle brackets.");

/** The limits, in one place: the tool's input, the check on stored rows, and (repeated in SQL) migration 0010. */
export const PLAYBOOK_LIMITS = { productTerms: 10, signOffSteps: 8 } as const;

export const CompanyPlaybook = z.object({
  monthly_revenue_target: z.number().min(0).nullable().describe("Monthly revenue target in the company's currency, or null if none is set."),
  product_terms: z.array(PlaybookLine).max(PLAYBOOK_LIMITS.productTerms).describe("Short product and pricing terms."),
  sign_off_steps: z.array(PlaybookLine).max(PLAYBOOK_LIMITS.signOffSteps).describe("Steps a monthly review needs before it is final, in order."),
  updated_at: z.string().describe("When the playbook last changed, as an ISO 8601 timestamp."),
});
export type CompanyPlaybook = z.infer<typeof CompanyPlaybook>;

/** The fields an admin can change; leaving one out keeps its value. */
export type PlaybookChange = Partial<Omit<CompanyPlaybook, "updated_at">>;

const COLUMNS = `monthly_revenue_target::float8 as monthly_revenue_target, product_terms, sign_off_steps,
                 to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at`;

/** The company's playbook, or null if it has never written one. */
export async function readPlaybook(tx: Tx): Promise<CompanyPlaybook | null> {
  const [row] = await tx.queryForCompany(`select ${COLUMNS} from company_playbook where org_id = $1`);
  return row ? CompanyPlaybook.parse(row) : null;
}

/**
 * Creates the playbook or changes the given fields, keeping the rest. An
 * explicit null target clears it; a missing one keeps it.
 */
export async function writePlaybook(tx: Tx, change: PlaybookChange, updatedBy: string): Promise<CompanyPlaybook> {
  const targetGiven = change.monthly_revenue_target !== undefined;
  const [row] = await tx.queryForCompany(
    `insert into company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
     values ($1, $3::numeric, coalesce($4::text[], '{}'), coalesce($5::text[], '{}'), $6)
     on conflict (org_id) do update
        set monthly_revenue_target = case when $2::boolean then excluded.monthly_revenue_target
                                          else company_playbook.monthly_revenue_target end,
            product_terms  = coalesce($4::text[], company_playbook.product_terms),
            sign_off_steps = coalesce($5::text[], company_playbook.sign_off_steps),
            updated_by = excluded.updated_by, updated_at = now()
     returning ${COLUMNS}`,
    [targetGiven, change.monthly_revenue_target ?? null, change.product_terms ?? null, change.sign_off_steps ?? null, updatedBy],
  );
  return CompanyPlaybook.parse(row);
}
