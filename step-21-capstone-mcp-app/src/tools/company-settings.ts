import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanySettings, readSettings, SettingsIncomplete, writeSettings } from "../db/settings";
import { forTenant } from "../db/tenant";
import { describeForLog } from "../log";
import { getTenant, hasRole, type TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/names";
import { roleRequired, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { log } from "../observability/log";

// Each company's settings: stored in Neon (company_settings, under row-level
// security), cached in Workers KV under tenantKey(tenant, "settings"), which
// is org:<orgId>:settings. The cache only ever holds what Neon said for THAT
// company; the key comes from the verified token, never from tool input.

// A cached copy lives at most 5 minutes. Updates clear it at once; the
// expiry bounds how stale a copy can get if clearing ever fails.
const CACHE_TTL_SECONDS = 300;

function describe(settings: CompanySettings): string {
  return (
    `Currency ${settings.currency}; time zone ${settings.timezone}; ` +
    `stock adjustments of more than ${settings.adjustment_threshold} units need a manager` +
    ` (last changed ${settings.updated_at}).`
  );
}

/** A time zone the runtime knows (Intl), so a typo can't be saved and break every date later. */
function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** From KV if cached, else from Neon (then cached). Null when the company has none yet, which is never cached. */
export async function loadSettings(tenant: TenantContext): Promise<CompanySettings | null> {
  const key = tenantKey(tenant, "settings");
  const cached = CompanySettings.safeParse(await env.TENANT_KV.get(key, "json"));
  if (cached.success) return cached.data;

  const settings = await forTenant(tenant, "read", readSettings);
  if (settings) await env.TENANT_KV.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return settings;
}

export function registerCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the settings of the company this connection is for: its currency, its time zone and the adjustment " +
        "threshold (a stock adjustment of more than this many units needs a manager). Money amounts and dates " +
        "follow these settings.",
      inputSchema: z.object({}),
      outputSchema: CompanySettings,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) =>
      withStorageErrors("get_company_settings", "Try again in a moment.", async () => {
        const settings = await loadSettings(getTenant(ctx));
        if (!settings) {
          // No made-up default and no other company's choice (lesson 19.11).
          return toolError(
            "This company hasn't set its settings yet (currency, time zone and adjustment threshold). " +
              "The company's owner can set them with update_company_settings. Don't assume any values meanwhile.",
          );
        }
        return { content: [{ type: "text" as const, text: describe(settings) }], structuredContent: settings };
      }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (owner only)",
      description:
        "Change the settings of the company this connection is for. Only the company's owner may use this; for anyone else " +
        "it returns a permission error. Give only the fields to change; the others keep their values. The first time a " +
        "company sets its settings, currency and adjustment_threshold are needed (the time zone defaults to UTC). It first " +
        "asks the user to confirm the new values by typing UPDATE (a form, or a second call with confirmation_token).",
      inputSchema: z
        .object({
          currency: z
            .string()
            .regex(/^[A-Za-z]{3}$/, "Use a three-letter ISO 4217 code, such as PKR, USD or EUR.")
            .transform((code) => code.toUpperCase())
            .optional()
            .describe("Three-letter ISO 4217 currency code, such as PKR, USD or EUR."),
          timezone: z
            .string()
            .min(1)
            .max(64)
            .refine(isTimeZone, "Use an IANA time zone name, such as Asia/Karachi or Europe/London.")
            .optional()
            .describe("The company's IANA time zone, such as Asia/Karachi or Europe/London."),
          adjustment_threshold: z
            .number()
            .int()
            .min(0)
            .max(1_000_000)
            .optional()
            .describe("A stock adjustment of more than this many units (up or down) needs a manager. 0 means every adjustment does."),
          ...ConfirmationFields,
        })
        .refine((change) => Object.values(change).some((value) => value !== undefined), "Give at least one setting to change."),
      outputSchema: CompanySettings,
      // Overwrites the current values (not additive), so destructive; setting
      // the same values twice leaves the same state, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("update_company_settings", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "owner")) return roleRequired("owner", tenant.role, "change company settings");
      const { confirmation_token: _token, confirm_text: _typed, ...change } = input;

      // Settings change what every member may do and how amounts read: the user confirms the
      // exact new values first (src/confirm/confirmation.ts).
      const values = Object.entries(change)
        .filter(([, value]) => value !== undefined)
        .map(([field, value]) => `${field.replaceAll("_", " ")} to ${value}`);
      const gate = await confirmBeforeActing(ctx, {
        tool: "update_company_settings",
        args: input,
        summary: `This will set this company's ${values.join(", ")}, replacing the current values for everyone in the company.`,
        word: "UPDATE",
      });
      if (gate) return gate;

      return withStorageErrors("update_company_settings", "Nothing was changed. Try again in a moment.", async () => {
        let settings: CompanySettings;
        try {
          settings = await forTenant(tenant, "write", (tx) => writeSettings(tx, change, tenant.userId));
        } catch (error) {
          if (error instanceof SettingsIncomplete) {
            return toolError(
              `This company has no settings yet, so currency and adjustment_threshold are needed the first time. Missing: ${error.missing.join(", ")}. ` +
                "Ask the user for them, then call update_company_settings again with them. Nothing was saved.",
            );
          }
          throw error;
        }

        // Clear the cached copy, so the next read comes from Neon. If this
        // fails, the change is still saved; the stale copy expires within
        // CACHE_TTL_SECONDS. KV may also take up to a minute to see the
        // deletion in other locations.
        try {
          await env.TENANT_KV.delete(tenantKey(tenant, "settings"));
        } catch (error) {
          log.warn("settings cache not cleared", { orgId: tenant.orgId, requestId: tenant.requestId, ...describeForLog(error) });
        }

        return {
          content: [{ type: "text" as const, text: `Saved. ${describe(settings)}` }],
          structuredContent: settings,
        };
      });
    },
  );
}
