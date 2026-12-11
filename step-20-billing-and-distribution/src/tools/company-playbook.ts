import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanyPlaybook, PLAYBOOK_LIMITS, PlaybookLine, writePlaybook } from "../db/playbook";
import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { playbookCacheKey } from "../skills/playbook";
import { getTenant, hasRole } from "../tenant/context";
import { adminOnly, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { log } from "../observability/log";

// The company admin's way to write the company-playbook skill's data. It
// stores plain values in Neon (company_playbook, under row-level security);
// the server renders them into the skill as quoted data. Nothing an admin
// writes here becomes an instruction to the model.

export function registerCompanyPlaybook(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook (admins only)",
      description:
        "Change the sales playbook of the company this connection is for: its monthly revenue target, short product terms " +
        "and the steps a monthly sales review needs before it is final. Only company admins may use this; for anyone else it " +
        "returns a permission error. Give only the fields to change; the others keep their values. A list you give replaces " +
        "the whole list. Each entry is one line of plain text. The playbook is offered to this company's users as the " +
        "company-playbook skill, and their app may ask them to approve it again after a change. It first asks the user to " +
        "confirm the new text by typing REPLACE (a form, or a second call with confirmation_token).",
      inputSchema: z
        .object({
          monthly_revenue_target: z
            .number()
            .min(0)
            .max(1_000_000_000)
            .multipleOf(0.01)
            .nullable()
            .optional()
            .describe("Revenue the company aims for each month, in its own currency. null removes the target."),
          product_terms: z
            .array(PlaybookLine)
            .max(PLAYBOOK_LIMITS.productTerms)
            .optional()
            .describe(`Up to ${PLAYBOOK_LIMITS.productTerms} short terms, such as "Net 30 for wholesale accounts". Replaces the list.`),
          sign_off_steps: z
            .array(PlaybookLine)
            .max(PLAYBOOK_LIMITS.signOffSteps)
            .optional()
            .describe(`Up to ${PLAYBOOK_LIMITS.signOffSteps} steps, in order, such as "Finance lead approves the review". Replaces the list.`),
          ...ConfirmationFields,
        })
        .refine((change) => Object.values(change).some((value) => value !== undefined), "Give at least one field to change."),
      outputSchema: CompanyPlaybook,
      // Overwrites the current values, so destructive; the same call twice
      // leaves the same state, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("update_company_playbook", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "admin")) return adminOnly("change the company playbook");
      const { confirmation_token: _token, confirm_text: _typed, ...change } = input;

      // The playbook is served to every member's assistant as a skill, so the
      // user sees the exact new text and confirms it (src/confirm/confirmation.ts):
      // an instruction slipped into it would reach everyone (SECURITY.md R4).
      const parts: string[] = [];
      if (change.monthly_revenue_target !== undefined) {
        parts.push(change.monthly_revenue_target === null ? "remove the monthly revenue target" : `set the monthly revenue target to ${change.monthly_revenue_target}`);
      }
      if (change.product_terms) parts.push(`replace the product terms with: ${change.product_terms.map((line) => `"${line}"`).join("; ") || "(none)"}`);
      if (change.sign_off_steps) parts.push(`replace the sign-off steps with: ${change.sign_off_steps.map((line) => `"${line}"`).join("; ") || "(none)"}`);
      const gate = await confirmBeforeActing(ctx, {
        tool: "update_company_playbook",
        args: input,
        summary: `This will ${parts.join(", and ")}. Every member's assistant gets the new playbook as a skill.`,
        word: "REPLACE",
      });
      if (gate) return gate;

      return withStorageErrors("update_company_playbook", "Nothing was changed. Try again in a moment.", async () => {
        const playbook = await forTenant(tenant, "write", (tx) => writePlaybook(tx, change, tenant.userId));

        // Clear the cached copy so the next skills request renders the new
        // playbook. If this fails, the change is still saved and the stale copy
        // expires within the cache's lifetime (src/skills/playbook.ts).
        try {
          await env.TENANT_KV.delete(playbookCacheKey(tenant));
        } catch (error) {
          log.warn("playbook cache not cleared", { orgId: tenant.orgId, requestId: tenant.requestId, ...describeForLog(error) });
        }

        const target = playbook.monthly_revenue_target === null ? "no monthly target" : `a monthly target of ${playbook.monthly_revenue_target.toFixed(2)}`;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Saved: ${target}, ${playbook.product_terms.length} product term(s) and ${playbook.sign_off_steps.length} sign-off step(s). ` +
                "The company-playbook skill now serves the new version.",
            },
          ],
          structuredContent: playbook,
        };
      });
    },
  );
}
