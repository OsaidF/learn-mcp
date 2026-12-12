import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { largeShareSummary } from "../billing/share";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { forTenant, type Tx } from "../db/tenant";
import type { ImportMessage } from "../import/message";
import { planImport } from "../import/plan";
import { sendImportMessages } from "../import/send";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { plainLine } from "../schemas/plain-text";
import { IMPORT_COLUMNS, ImportKind, type ImportReport, ImportStarted, ImportStatusOutput, ImportStatusValue, MAX_CSV_CHARS, MAX_IMPORT_ROWS } from "../schemas/imports";
import { getTenant, hasRole, type TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/names";
import { WIDGETS } from "../widgets/resources";
import { roleRequired, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { markdownTable } from "./table";

// CSV imports (the Queues extra, step 12).
//
// start_import is the PRODUCER: it checks only what makes the whole file
// unusable, records the import in Neon, puts the rows on the imports queue in
// messages of up to 100 rows, and answers at once with an import_id. The
// Worker's queue consumer (src/import/consumer.ts) writes them in the
// background, and get_import_status reports how it went, row by row.

const columns = (kind: ImportKind) => {
  const { required, optional } = IMPORT_COLUMNS[kind];
  return `${required.join(",")}${optional.length > 0 ? ` (optional: ${optional.join(",")})` : ""}`;
};

const WHAT: Record<ImportKind, string> = {
  price_list: "set what suppliers charge",
  stock_count: "record a stock count",
};

export function registerImportTools(server: McpServer): void {
  server.registerTool(
    "start_import",
    {
      title: "Import a price list or stock count (CSV)",
      description:
        "Starts a background import of CSV text, for files too large to enter one by one. Two kinds:\n" +
        `- price_list: a supplier's prices. Header: ${columns("price_list")}. Sets what each existing supplier charges for each ` +
        "existing product. Needs a manager or the owner.\n" +
        `- stock_count: a physical count. Header: ${columns("stock_count")}. For each SKU whose count differs from stock on hand, ` +
        "records a 'count' movement to the counted number. Anyone may import a count, but a row that changes stock by more " +
        "than the company's adjustment threshold needs a manager (that row fails, the others go in).\n" +
        `At most ${MAX_IMPORT_ROWS} rows. Suppliers and products must already exist (upsert_supplier, upsert_product). ` +
        "Answers at once with an import_id; call get_import_status with it to see progress and every row that failed, and why. " +
        "The user confirms the row count first. Every call is a new import, so never send the same CSV twice: check " +
        "get_import_status first. For one or two items use record_stock_movement or upsert_supplier instead.",
      inputSchema: z.object({
        kind: ImportKind.describe("price_list or stock_count."),
        csv: z.string().min(1).max(MAX_CSV_CHARS).describe(`The CSV text, header first, at most ${MAX_CSV_CHARS.toLocaleString("en-US")} characters.`),
        file_name: plainLine(1, 120).optional().describe("The file's name, if the user gave one, to tell imports apart later."),
        ...ConfirmationFields,
      }),
      outputSchema: ImportStarted,
      // Not read-only: it starts writing. Destructive: a price list overwrites
      // prices, and a count moves stock. Not idempotent: the same CSV sent twice
      // is two imports (a count of the same numbers then changes nothing).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.importProgress.uri } },
    },
    async (input, ctx) => {
      const { kind, csv, file_name } = input;
      const limited = await checkWriteLimit("start_import", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      // The consumer checks this again before every message, so a manager demoted mid-import stops it.
      if (kind === "price_list" && !hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "import a supplier price list");

      const planned = planImport(kind, csv);
      if (!planned.ok) return toolError(planned.problem);
      const { plan } = planned;

      // An import can't be undone with these tools, and a CSV can carry text
      // written to steer the model. So the user confirms the counts, bound to
      // this exact CSV, before anything is queued. Step 20: with the share of
      // the month's import allowance, if it's a large one.
      const share = await largeShareSummary(tenant, { import_rows: plan.rows }).catch(() => null);
      const gate = await confirmBeforeActing(ctx, {
        tool: "start_import",
        args: input,
        summary:
          `This will import ${plan.rows} ${kind === "price_list" ? "price" : "count"} row${plan.rows === 1 ? "" : "s"}` +
          `${file_name ? ` from ${file_name}` : ""} to ${WHAT[kind]} for this company. ` +
          (kind === "price_list" ? "Existing prices for the same supplier and product are replaced." : "Stock on hand is set to each counted number.") +
          (share ? ` ${share}` : ""),
        word: "IMPORT",
      });
      if (gate) return gate;

      const importId = crypto.randomUUID();
      return withStorageErrors("start_import", "Nothing was imported; try again in a moment.", async () => {
        // 1. Record the import first, so the consumer can find it and get_import_status sees it at once.
        await forTenant(tenant, "write", (tx) =>
          tx.queryForCompany(
            `insert into imports (org_id, import_id, kind, created_by, file_name, rows_total, batches_total)
             values ($1, $2::uuid, $3, $4, $5, $6, $7)`,
            [importId, kind, tenant.userId, file_name ?? null, plan.rows, plan.batches.length],
          ),
        );

        // 2. Queue the rows, each message in the tenant envelope (no role: the consumer re-checks it).
        const startedAt = Date.now();
        const messages: ImportMessage[] = plan.batches.map((rows, batchNo) => ({ v: 1, envelope: tenantEnvelope(tenant), importId, kind, batchNo, startedAt, rows }));
        try {
          await sendImportMessages(env.IMPORTS as Queue<ImportMessage>, messages);
        } catch (error) {
          // Some messages may be queued already. Marking the import failed makes
          // the consumer skip them, so a half-sent import never half-writes.
          log.error("start_import: sending to the queue failed", { requestId: tenant.requestId, ...describeForLog(error) });
          await forTenant(tenant, "write", (tx) =>
            tx.queryForCompany(`update imports set status = 'failed', reason = $3, finished_at = now() where org_id = $1 and import_id = $2::uuid`, [
              importId,
              "The rows could not be queued. Nothing was imported.",
            ]),
          );
          return toolError("The import couldn't be queued, so nothing was imported. Try again in a moment with the same CSV.");
        }

        const started: ImportStarted = { import_id: importId, kind, rows: plan.rows, batches: plan.batches.length, status: "queued" };
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Import ${importId} started: ${plan.rows} rows queued in ${plan.batches.length} batch${plan.batches.length === 1 ? "" : "es"}. ` +
                "They are written in the background; call get_import_status with this import_id to see progress and any rows that failed.",
            },
          ],
          structuredContent: started,
        };
      });
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check a CSV import",
      description:
        "Shows the IMPORT PROGRESS screen: how a CSV import (start_import) is going, its rows imported and failed, batches " +
        "done, and the failed rows with the reason for each (row 1 = the first line after the header). Pass the import_id " +
        "start_import returned; leave it out for the user's 5 latest imports. Shows only the user's own imports. While an " +
        "import runs, the screen refreshes itself, so don't call again just to follow it.",
      inputSchema: z.object({ import_id: z.uuid().optional().describe("The import_id from start_import. Leave out for the latest imports.") }),
      outputSchema: ImportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.importProgress.uri } },
    },
    async ({ import_id }, ctx) => {
      const tenant = getTenant(ctx);
      return withStorageErrors("get_import_status", "Try again in a moment.", async () => {
        const imports = await forTenant(tenant, "read", (tx) => report(tx, tenant, import_id));
        if (import_id && imports.length === 0) {
          // The same words whether the import doesn't exist, is a colleague's or another company's.
          return toolError(`No import ${import_id} was found among this user's imports. Call get_import_status with no import_id to list them.`);
        }
        const output: ImportStatusOutput = { imports };
        const text = imports.length === 0 ? "This user has no imports yet." : imports.map(reportText).join("\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: output };
      });
    },
  );
}

/** Failed rows listed one by one, at most. Past this, failures are summarised by reason. */
const LISTED_FAILURES = 10;
const LATEST_IMPORTS = 5;
const FINISHED = new Set(["done", "done_with_errors", "refused", "failed"]);

async function report(tx: Tx, tenant: TenantContext, importId: string | undefined): Promise<ImportReport[]> {
  const imports = await tx.queryForCompany(
    `select import_id::text as import_id, kind, file_name, status, reason, rows_total, batches_total,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
            to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as finished_at,
            (select coalesce(sum(rows_ok), 0)::int from import_batches b where b.org_id = i.org_id and b.import_id = i.import_id) as rows_imported,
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
    const reasons =
      rowsFailed > LISTED_FAILURES
        ? await tx.queryForCompany(
            `select reason, count(*)::int as rows from import_row_errors where org_id = $1 and import_id = $2::uuid group by reason order by count(*) desc, reason limit 10`,
            [i.import_id],
          )
        : [];
    const status = ImportStatusValue.parse(i.status);
    reports.push({
      import_id: String(i.import_id),
      kind: ImportKind.parse(i.kind),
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
    `Import ${r.import_id} (${r.kind}${r.file_name ? `, ${r.file_name}` : ""}): ${r.status}${r.finished ? "" : ", still running"}. ` +
    `${r.rows_imported} of ${r.rows_total} rows imported, ${r.rows_failed} failed; ${r.batches_done} of ${r.batches_total} batches done.` +
    (r.reason ? ` Reason: ${r.reason}` : "");
  if (r.failures.length === 0) return head;
  const more = r.rows_failed > r.failures.length ? `\n\nFirst ${r.failures.length} of ${r.rows_failed} failed rows:` : "\n\nFailed rows:";
  const byReason = r.failure_reasons.length > 0 ? `\n\nFailures by reason:\n${markdownTable(["reason", "rows"], r.failure_reasons)}` : "";
  return `${head}${more}\n${markdownTable(["row", "reason"], r.failures)}${byReason}`;
}
