import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { plainLine } from "../schemas/plain-text";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { forTenant } from "../db/tenant";
import { planImport } from "../import/plan";
import { sendImportMessages } from "../import/send";
import { describeForLog } from "../log";
import type { ImportMessage } from "../import/message";
import { IMPORT_COLUMNS, ImportStarted, MAX_CSV_CHARS, MAX_IMPORT_ROWS } from "../schemas/order-import";
import { getTenant, hasRole } from "../tenant/context";
import { tenantEnvelope } from "../tenant/names";
import { adminOnly, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { largeShareSummary } from "../billing/share";
import { log } from "../observability/log";

// bulk_import_orders: the PRODUCER side of the import queue (step 12).
//
// A tool call should answer in seconds, but writing thousands of orders takes
// far longer. So this tool only checks what would make the whole file
// unusable, records the import in Neon, puts the orders on the order-imports
// queue in small messages, and answers with an import ID. The Worker's queue
// consumer (src/import/consumer.ts) writes the orders in the background, and
// get_import_status reports how it went, row by row.

export function registerBulkImportOrders(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        "Starts a background import of past sales orders from CSV text, for company admins. The first line must be the header " +
        `${IMPORT_COLUMNS.join(",")} (any order), optionally plus note (a one-line note for the order, taken from its first line); then one line per order line. Lines sharing an order_ref become one order ` +
        "(same order_date and customer_email on each). order_date is YYYY-MM-DD, customer_email an existing customer's email, " +
        "product an existing product's exact name, quantity a whole number. Each imported order gets a new SO number and " +
        "today's catalog prices. It can't create customers or products. " +
        `At most ${MAX_IMPORT_ROWS} lines per call. Answers at once with an import_id; the orders are written in the ` +
        "background, so call get_import_status with that ID to see progress and any rows that failed, and why. " +
        "Every call starts a new import, so never send the same CSV twice: check get_import_status first.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1)
          .max(MAX_CSV_CHARS)
          .describe(`The CSV text, header first, at most ${MAX_CSV_CHARS.toLocaleString("en-US")} characters.`),
        file_name: plainLine(1, 120).optional().describe("The file's name, if the user gave one, to tell imports apart later."),
        ...ConfirmationFields,
      }),
      outputSchema: ImportStarted,
      // Not read-only: it starts writing orders. Not destructive: it only adds
      // orders, never changes or removes any. Not idempotent: the same CSV sent
      // twice is two imports. Closed world: only this server's database and queue.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) => {
      const { csv, file_name } = input;
      const limited = await checkWriteLimit("bulk_import_orders", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      // Loading years of orders is an admin's job. The consumer checks it again
      // before every message, so a demoted admin's import stops part-way.
      if (!hasRole(tenant, "admin")) return adminOnly("import orders in bulk");

      const planned = planImport(csv);
      if (!planned.ok) return toolError(planned.problem);
      const { plan } = planned;

      // Step 16: imported orders can't be removed with these tools, and a CSV
      // can carry text written to steer the model. So a person confirms the
      // counts, bound to this exact CSV, before anything is queued.
      // Step 20: and how much of the month's import allowance it uses, if that's a large share.
      const share = await largeShareSummary(tenant, { import_rows: plan.rows }).catch(() => null);
      const gate = await confirmBeforeActing(ctx, {
        tool: "bulk_import_orders",
        args: input,
        summary:
          `This will import ${plan.orders} order${plan.orders === 1 ? "" : "s"} (${plan.rows} line${plan.rows === 1 ? "" : "s"})` +
          `${file_name ? ` from ${file_name}` : ""} into this company, each with a new SO number at today's catalog prices. ` +
          "Imported orders can't be removed with these tools." +
          (share ? ` ${share}` : ""),
        word: "IMPORT",
      });
      if (gate) return gate;

      const importId = crypto.randomUUID();

      return withStorageErrors("bulk_import_orders", "Nothing was imported; try again in a moment.", async () => {
        // 1. Record the import first, so the consumer can find it, and so
        //    get_import_status can see it even before the first message runs.
        await forTenant(tenant, "write", (tx) =>
          tx.queryForCompany(
            `insert into imports (org_id, import_id, created_by, file_name, rows_total, orders_total, batches_total)
             values ($1, $2::uuid, $3, $4, $5, $6, $7)`,
            [importId, tenant.userId, file_name ?? null, plan.rows, plan.orders, plan.batches.length],
          ),
        );

        // 2. Put the orders on the queue, each message in the tenant envelope.
        //    startedAt lets the consumer stop if the company's plan goes down after this (step 20).
        const startedAt = Date.now();
        const messages: ImportMessage[] = plan.batches.map((orders, batchNo) => ({
          v: 1,
          envelope: tenantEnvelope(tenant),
          importId,
          batchNo,
          startedAt,
          orders,
        }));
        try {
          await sendImportMessages(env.ORDER_IMPORTS, messages);
        } catch (error) {
          // Some messages may be on the queue already. Marking the import
          // failed makes the consumer skip them, so a half-sent import never
          // half-writes.
          log.error("bulk_import_orders: sending to the queue failed", { requestId: tenant.requestId, ...describeForLog(error) });
          await forTenant(tenant, "write", (tx) =>
            tx.queryForCompany(
              `update imports set status = 'failed', reason = $3, finished_at = now() where org_id = $1 and import_id = $2::uuid`,
              [importId, "The rows could not be queued. Nothing was imported."],
            ),
          );
          return toolError("The import couldn't be queued, so nothing was imported. Try again in a moment with the same CSV.");
        }

        const started: ImportStarted = {
          import_id: importId,
          rows: plan.rows,
          orders: plan.orders,
          batches: plan.batches.length,
          status: "queued",
        };
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Import ${importId} started: ${plan.rows} lines (${plan.orders} orders) queued in ${plan.batches.length} ` +
                `batch${plan.batches.length === 1 ? "" : "es"}. The orders are written in the background; call ` +
                "get_import_status with this import_id to see progress and any rows that failed.",
            },
          ],
          structuredContent: started,
        };
      });
    },
  );
}
