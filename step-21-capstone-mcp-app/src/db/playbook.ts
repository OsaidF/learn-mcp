import { z } from "zod";
import { SINGLE_LINE, SINGLE_LINE_MESSAGE } from "../schemas/plain-text";
import type { Tx } from "./tenant";

// Each company's playbook (migration 0004), read and written inside that
// company's own transaction (forTenant), so row-level security applies.
// $1 is always the caller's company, added by tx.queryForCompany.

/**
 * One line of company-written text. It ends up quoted inside the
 * company-playbook skill, so it is kept to plain text that can't change the
 * skill's layout: one line, no control or invisible characters, no backticks
 * (which could close the quoted block) and no angle brackets (no HTML or tags).
 *
 * The characters are spelled out as ranges (see SINGLE_LINE) rather than
 * Unicode classes such as \p{Cc}: this pattern is published in the
 * tool's JSON Schema, and clients check it with their own regex engines.
 * Python's, which ChatGPT uses, has no \p{...} classes, and ChatGPT refused
 * to connect while the schema contained one.
 */
export const PlaybookLine = z
  .string()
  .trim()
  .min(3)
  .max(200)
  // Hidden characters first (control, zero-width, right-to-left overrides:
  // src/schemas/plain-text.ts), then the layout characters of the skill.
  .regex(SINGLE_LINE, SINGLE_LINE_MESSAGE)
  .regex(/^[^`<>]+$/, "Use one line of plain text: no backticks or angle brackets.");

/** The limits, in one place: the tool's input, the check on stored rows, and (repeated in SQL) the migration. */
export const PLAYBOOK_LIMITS = { reorderRules: 15, approvers: 5 } as const;

export const CompanyPlaybook = z.object({
  reorder_rules: z
    .array(PlaybookLine)
    .max(PLAYBOOK_LIMITS.reorderRules)
    .describe("The company's written reorder procedures, such as \"Split orders over 5000 across two suppliers\"."),
  approvers: z
    .array(PlaybookLine)
    .max(PLAYBOOK_LIMITS.approvers)
    .describe("Who approves which purchase orders, such as \"Ali approves anything from FreshCo\"."),
  updated_at: z.string().describe("When the playbook last changed, as an ISO 8601 timestamp."),
});
export type CompanyPlaybook = z.infer<typeof CompanyPlaybook>;

/** The fields a manager can change; leaving one out keeps its value. */
export type PlaybookChange = Partial<Omit<CompanyPlaybook, "updated_at">>;

const COLUMNS = `reorder_rules, approvers,
                 to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as updated_at`;

/** The company's playbook, or null if it has never written one. */
export async function readPlaybook(tx: Tx): Promise<CompanyPlaybook | null> {
  const [row] = await tx.queryForCompany(`select ${COLUMNS} from company_playbook where org_id = $1`);
  return row ? CompanyPlaybook.parse(row) : null;
}

/** Creates the playbook or replaces the given lists, keeping the rest. */
export async function writePlaybook(tx: Tx, change: PlaybookChange, updatedBy: string): Promise<CompanyPlaybook> {
  const [row] = await tx.queryForCompany(
    `insert into company_playbook (org_id, reorder_rules, approvers, updated_by)
     values ($1, coalesce($2::text[], '{}'), coalesce($3::text[], '{}'), $4)
     on conflict (org_id) do update
        set reorder_rules = coalesce($2::text[], company_playbook.reorder_rules),
            approvers     = coalesce($3::text[], company_playbook.approvers),
            updated_by = excluded.updated_by, updated_at = now()
     returning ${COLUMNS}`,
    [change.reorder_rules ?? null, change.approvers ?? null, updatedBy],
  );
  return CompanyPlaybook.parse(row);
}
