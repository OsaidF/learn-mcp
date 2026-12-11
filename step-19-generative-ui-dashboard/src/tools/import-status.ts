import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGETS } from "../widgets/resources";
import { z } from "zod";
import { forTenant, type Tx } from "../db/tenant";
import { type ImportReport, ImportStatusOutput, ImportStatusValue } from "../schemas/order-import";
import { getTenant, type TenantContext } from "../tenant/context";
import { toolError, withStorageErrors } from "./errors";
import { markdownTable } from "./table";

// get_import_status: how a bulk import (bulk_import_orders) is going, read
// from Neon, where the queue consumer records every finished message and every
// failed row. Only the caller's own imports, inside their own company: the
// company by row-level security and the query, the user by created_by.

/** Failed rows listed one by one, at most. Past this, failures are summarised by reason. */
const LISTED_FAILURES = 10;
/** Imports shown when no import_id is given. */
const LATEST_IMPORTS = 5;

const FINISHED = new Set(["done", "done_with_errors", "refused", "failed"]);

async function report(tx: Tx, tenant: TenantContext, importId: string | undefined): Promise<ImportReport[]> {
  const imports = await tx.queryForCompany(
    `select import_id::text as import_id, file_name, status, reason, rows_total, batches_total,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
            to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as finished_at,
            (select count(*)::int from order_items oi join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
              where o.org_id = i.org_id and o.source_import_id = i.import_id) as rows_imported,
            (select count(*)::int from import_row_errors e where e.org_id = i.org_id and e.import_id = i.import_id) as rows_failed,
            (select count(*)::int from import_batches b where b.org_id = i.org_id and b.import_id = i.import_id) as batches_done
       from imports i
      where i.org_id = $1 and i.created_by = $2 and ($3::uuid is null or i.import_id = $3::uuid)
      order by i.created_at desc
      limit ${LATEST_IMPORTS}`,
    [tenant.userId, importId ?? null],
  );

  const reports: ImportReport[] = [];
  for (const i of imports) {
    const failures = await tx.queryForCompany(
      `select row_number as row, reason from import_row_errors where org_id = $1 and import_id = $2::uuid order by row_number limit ${LISTED_FAILURES}`,
      [i.import_id],
    );
    const rowsFailed = Number(i.rows_failed);
    // A summary by reason only when the list above is cut short, to keep the answer small.
    const reasons =
      rowsFailed > LISTED_FAILURES
        ? await tx.queryForCompany(
            `select reason, count(*)::int as rows from import_row_errors where org_id = $1 and import_id = $2::uuid
              group by reason order by count(*) desc, reason limit 10`,
            [i.import_id],
          )
        : [];
    const status = ImportStatusValue.parse(i.status);
    reports.push({
      import_id: String(i.import_id),
      file_name: (i.file_name as string | null) ?? null,
      status,
      finished: FINISHED.has(status),
      reason: (i.reason as string | null) ?? null,
      rows_total: Number(i.rows_total),
      rows_imported: Number(i.rows_imported),
      rows_failed: rowsFailed,
      batches_done: Number(i.batches_done),
      batches_total: Number(i.batches_total),
      created_at: String(i.created_at),
      finished_at: (i.finished_at as string | null) ?? null,
      failures: failures.map((f) => ({ row: Number(f.row), reason: String(f.reason) })),
      failure_reasons: reasons.map((r) => ({ reason: String(r.reason), rows: Number(r.rows) })),
    });
  }
  return reports;
}

function reportText(r: ImportReport): string {
  const head =
    `Import ${r.import_id}${r.file_name ? ` (${r.file_name})` : ""}: ${r.status}${r.finished ? "" : ", still running"}. ` +
    `${r.rows_imported} of ${r.rows_total} lines imported, ${r.rows_failed} failed; ` +
    `${r.batches_done} of ${r.batches_total} batches done.` +
    (r.reason ? ` Reason: ${r.reason}` : "");
  if (r.failures.length === 0) return head;
  const more = r.rows_failed > r.failures.length ? `\n\nFirst ${r.failures.length} of ${r.rows_failed} failed lines:` : "\n\nFailed lines:";
  const byReason =
    r.failure_reasons.length > 0 ? `\n\nFailures by reason:\n${markdownTable(["reason", "rows"], r.failure_reasons)}` : "";
  return `${head}${more}\n${markdownTable(["row", "reason"], r.failures)}${byReason}`;
}

export function registerImportStatus(server: McpServer): void {
  // Linked to the import progress widget (step 19), which refreshes itself while the import runs.
  registerAppTool(
    server,
    "get_import_status",
    {
      title: "Check a bulk import",
      description:
        "Shows how a bulk order import (bulk_import_orders) is going: its status, lines imported and failed, batches done, " +
        "and the failed lines with the reason for each (row 1 = the first line after the CSV header). Pass the import_id " +
        `bulk_import_orders returned; leave it out to see the user's ${LATEST_IMPORTS} latest imports. Shows only the user's own ` +
        "imports. An import still running changes from call to call: wait a few seconds between checks. In apps with " +
        "widgets, a progress card shows it and refreshes itself, so don't call again just to follow it.",
      inputSchema: z.object({
        import_id: z.uuid().optional().describe("The import_id from bulk_import_orders. Leave out for the latest imports."),
      }),
      outputSchema: ImportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.importProgress.uri } },
    },
    async ({ import_id }, ctx) => {
      const tenant = getTenant(ctx);
      return withStorageErrors("get_import_status", "Try again in a moment.", async () => {
        const imports = await forTenant(tenant, "read", (tx) => report(tx, tenant, import_id));
        if (import_id && imports.length === 0) {
          // The same words whether the import doesn't exist, is a colleague's,
          // or belongs to another company: none of those may be told apart.
          return toolError(
            `No import ${import_id} was found among this user's imports. Call get_import_status with no import_id to list them.`,
          );
        }
        const output: ImportStatusOutput = { imports };
        const text = imports.length === 0 ? "This user has no bulk imports yet." : imports.map(reportText).join("\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: output };
      });
    },
  );
}
