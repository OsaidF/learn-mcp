import { companyUsage } from "../billing/company-usage-stub";
import { insertMovement, onHand, productsBySku, supplierByName } from "../db/inventory";
import { forTenant, type Tx } from "../db/tenant";
import { publishEvent } from "../events/emit";
import { recordEvent } from "../events/log";
import { describeForLog } from "../log";
import { log } from "../observability/log";
import { type QueueMessage, retryDelaySeconds } from "../queues";
import { type Refusal, hasRole, resolveTenant, type TenantContext } from "../tenant/context";
import { serviceIdentity } from "../tenant/service";
import { loadSettings } from "../tools/company-settings";
import { isPlainLine } from "../tools/text";
import { type ImportMessage as Message, ImportMessage, type ImportRow } from "./message";

// The CONSUMER side of the imports queue (step 12). Cloudflare calls the
// Worker's queue() handler (src/index.ts) with a batch of messages; each
// carries up to 100 rows of one import.
//
// Delivery is AT LEAST ONCE: a message can arrive twice, or out of order, so
// doing one again must change nothing:
//   - a message's writes and its import_batches row ("this message is done")
//     commit in ONE transaction: all of it, or none of it;
//   - a message whose import_batches row exists is skipped;
//   - a price row is an upsert (the same price twice is the same price), and a
//     count row's movement is keyed import:<import_id>:<row>, unique in the
//     ledger, so even two copies running at once record it once.
//
// What retries and what doesn't:
//   - Bad DATA (unknown SKU, a negative count) never retries: it would fail
//     the same way every time. The row is kept with its reason in
//     import_row_errors, and the message is acked.
//   - A REFUSAL (the user left the company, or lost the role this kind needs,
//     or the plan ended) never retries either: the import is marked refused,
//     with the reason, and this message writes nothing.
//   - A passing failure (Neon waking up, a dropped connection) is retried
//     with a growing delay. On the last try the rows are recorded as failed
//     first, then the message goes to the dead-letter queue, so the import
//     still finishes and a person can look at the message.

/** Must match max_retries for the imports queue in wrangler.jsonc. A message is tried 1 + MAX_RETRIES times. */
export const MAX_RETRIES = 5;

/** Handles every message of one batch, one at a time. Never throws: each message is acked or retried on its own. */
export async function consumeImports(messages: readonly QueueMessage[], authDb: D1Database): Promise<void> {
  for (const message of messages) {
    try {
      await handleMessage(message, authDb);
      message.ack();
    } catch (error) {
      await retryLater(message, authDb, error);
    }
  }
}

async function retryLater(message: QueueMessage, authDb: D1Database, error: unknown): Promise<void> {
  const parsed = ImportMessage.safeParse(message.body);
  const lastTry = message.attempts > MAX_RETRIES;
  log.error("import: a message failed", {
    messageId: message.id,
    attempts: message.attempts,
    lastTry,
    requestId: parsed.success ? parsed.data.envelope.requestId : undefined,
    ...describeForLog(error),
  });
  if (lastTry && parsed.success) {
    // Out of retries: record its rows as failed (and the batch as finished),
    // so get_import_status tells the truth and the import can still finish.
    try {
      const company = await serviceIdentity(authDb, parsed.data.envelope);
      if (company) {
        await forTenant(company, "write", async (tx) => {
          const reason = `Could not be written after ${MAX_RETRIES + 1} tries (a database problem, not the data). Import these rows again.`;
          await recordFailures(tx, parsed.data.importId, parsed.data.rows.map((r) => ({ row: r.row, reason })));
          await finishBatch(tx, parsed.data, 0);
        });
      }
    } catch (recordError) {
      log.error("import: could not record a failed message", describeForLog(recordError));
    }
  }
  // After the last try, Cloudflare moves the message to the imports dead-letter queue.
  message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
}

// --------------------------------------------------------------------------

/** The least role each kind needs. A price list changes what the company pays, as upsert_supplier does: a manager. */
const ROLE_NEEDED = { price_list: "manager", stock_count: "staff" } as const;

async function handleMessage(message: QueueMessage, authDb: D1Database): Promise<void> {
  const parsed = ImportMessage.safeParse(message.body);
  if (!parsed.success) {
    // Not a message this code can read: retrying won't change that. Nothing of
    // the body goes to the logs (it holds the company's data).
    log.error("import: unreadable message dropped", { messageId: message.id, issues: parsed.error.issues.length });
    return;
  }
  const body = parsed.data;

  // Authority at run time: the user who started the import must STILL be in
  // the company with the role this kind needs, checked in D1 now, before every
  // message. The envelope says who asked; it never proves they still may.
  const resolved = await resolveTenant(authDb, body.envelope);
  if (!resolved.ok) return refuse(authDb, body, resolved.refusal);
  if (!hasRole(resolved.tenant, ROLE_NEEDED[body.kind])) return refuse(authDb, body, "demoted");
  const tenant: TenantContext = { ...resolved.tenant, requestId: body.envelope.requestId };

  // Step 20: if the company's plan went down after the import was queued, stop.
  if (await companyUsage(tenant).planEndedSince(body.startedAt)) return refuse(authDb, body, "plan_ended");

  // A count may move stock by more than the company's threshold only for a manager, as in record_stock_movement.
  const threshold = body.kind === "stock_count" && !hasRole(tenant, "manager") ? ((await loadSettings(tenant))?.adjustment_threshold ?? 0) : null;

  const events = await forTenant(tenant, "write", (tx) => writeMessage(tx, tenant, body, threshold));
  // After commit: push each stock.low to subscribers (never fails the message).
  for (const eventId of events) await publishEvent(tenant, eventId);
}

const REFUSAL_REASON: Record<Refusal | "demoted" | "plan_ended", string> = {
  plan_ended: "The company's plan changed to one without imports after this import started, so the remaining rows were not imported. The owner can change the plan and the rows can be imported again.",
  not_a_member: "The user who started this import is no longer a member of the company, so the remaining rows were not imported.",
  demoted: "The user who started this import no longer has the role this import needs, so the remaining rows were not imported.",
  unknown_role: "The user who started this import no longer has a role this server knows, so the remaining rows were not imported.",
  no_company_in_token: "The import's message did not name a valid company and user, so nothing was imported.",
  company_not_set_up: "The company is not set up on this server, so nothing was imported.",
};

/**
 * Marks the import refused, with the reason, and writes nothing else. This
 * write is not made for the user (who may no longer belong to the company):
 * it runs as the import service, scoped to the company the message names, and
 * only updates the import's own record. The log says so.
 */
async function refuse(authDb: D1Database, body: Message, reason: Refusal | "demoted" | "plan_ended"): Promise<void> {
  log.warn("import refused", {
    actor: "service:imports",
    onBehalfOf: body.envelope.userId,
    orgId: body.envelope.orgId,
    requestId: body.envelope.requestId,
    importId: body.importId,
    reason,
  });
  const company = await serviceIdentity(authDb, body.envelope);
  if (!company) return; // no such company: there is no record to update
  await forTenant(company, "write", (tx) =>
    tx.queryForCompany(
      `update imports set status = 'refused', reason = $4, finished_at = now()
        where org_id = $1 and import_id = $2::uuid and created_by = $3
          and status not in ('done', 'done_with_errors', 'refused', 'failed')`,
      [body.importId, body.envelope.userId, REFUSAL_REASON[reason]],
    ),
  );
}

// --------------------------------------------------------------------------

/** Writes one message inside the company's transaction. Returns the stock.low events to publish. Throws only for passing failures. */
async function writeMessage(tx: Tx, tenant: TenantContext, body: Message, threshold: number | null): Promise<string[]> {
  // The import must be this company's (row-level security and org_id both say
  // so), this user's, and of this kind. Locked, so two messages of one import
  // update its status one after the other.
  const [found] = await tx.queryForCompany("select status, created_by, kind from imports where org_id = $1 and import_id = $2::uuid for update", [body.importId]);
  if (!found || found.created_by !== tenant.userId || found.kind !== body.kind) {
    log.warn("import: message for an unknown import ignored", { requestId: tenant.requestId, importId: body.importId });
    return [];
  }
  if (["done", "done_with_errors", "refused", "failed"].includes(String(found.status))) return [];
  const [done] = await tx.queryForCompany("select 1 from import_batches where org_id = $1 and import_id = $2::uuid and batch_no = $3", [body.importId, body.batchNo]);
  if (done) return []; // already written: a repeated delivery

  const failures: { row: number; reason: string }[] = [];
  const events: string[] = [];
  let ok = 0;
  for (const row of body.rows) {
    const problem = row.problem ? `The row ${row.problem}.` : null;
    const outcome = problem ? { failed: problem } : await writeRow(tx, tenant, body, row, threshold);
    if ("failed" in outcome) failures.push({ row: row.row, reason: outcome.failed });
    else {
      ok += 1;
      if (outcome.eventId) events.push(outcome.eventId);
    }
  }
  await recordFailures(tx, body.importId, failures);
  await finishBatch(tx, body, ok);
  return events;
}

type RowOutcome = { failed: string } | { eventId: string | null };

/** One row, in a savepoint, so a row the database refuses never undoes the others. */
async function writeRow(tx: Tx, tenant: TenantContext, body: Message, row: ImportRow, threshold: number | null): Promise<RowOutcome> {
  const checked = body.kind === "price_list" ? checkPriceRow(row) : checkCountRow(row);
  if ("failed" in checked) return checked;
  await tx.query("savepoint import_row");
  try {
    const outcome = body.kind === "price_list" ? await writePrice(tx, checked as PriceRow) : await writeCount(tx, tenant, body, row.row, checked as CountRow, threshold);
    await tx.query("release savepoint import_row");
    return outcome;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // A value the database's own checks refuse is the row's fault: record it. Anything else is retried.
    if (code !== "23514" && code !== "22003") throw error;
    await tx.query("rollback to savepoint import_row");
    return { failed: "The database refused one of the values (out of range)." };
  }
}

const SKU = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const WHOLE = /^\d{1,7}$/;

/** A value quoted back only when it is a plain SKU, so a reason never repeats free text from the file. */
const skuText = (value: string) => (SKU.test(value) ? value : "(not a valid SKU)");

type PriceRow = { supplier: string; sku: string; unitPrice: number; minOrderQty: number | null; supplierSku: string | null };
type CountRow = { sku: string; counted: number; note: string | null };

function plainProblem(row: ImportRow): string | null {
  for (const [column, value] of Object.entries(row.fields)) {
    if (!isPlainLine(value)) return `${column} contains line breaks, tabs, control or invisible characters. Use plain text.`;
  }
  return null;
}

function checkPriceRow(row: ImportRow): PriceRow | { failed: string } {
  const hidden = plainProblem(row);
  if (hidden) return { failed: hidden };
  const f = row.fields;
  const supplier = f.supplier ?? "";
  const sku = (f.sku ?? "").toUpperCase();
  if (supplier.length < 2 || supplier.length > 120) return { failed: "supplier must be a supplier's name (2 to 120 characters)." };
  if (!SKU.test(sku)) return { failed: "sku is not a valid SKU (letters, digits, . _ -, up to 40)." };
  if (!MONEY.test(f.unit_price ?? "")) return { failed: `unit_price for ${sku} must be a number like 12.50 (no currency sign).` };
  const minOrder = f.min_order_qty ?? "";
  if (minOrder !== "" && (!WHOLE.test(minOrder) || Number(minOrder) < 1)) return { failed: `min_order_qty for ${sku} must be a whole number of at least 1.` };
  const supplierSku = f.supplier_sku ?? "";
  if (supplierSku.length > 40) return { failed: `supplier_sku for ${sku} is longer than 40 characters.` };
  return { supplier, sku, unitPrice: Number(f.unit_price), minOrderQty: minOrder === "" ? null : Number(minOrder), supplierSku: supplierSku === "" ? null : supplierSku };
}

function checkCountRow(row: ImportRow): CountRow | { failed: string } {
  const hidden = plainProblem(row);
  if (hidden) return { failed: hidden };
  const f = row.fields;
  const sku = (f.sku ?? "").toUpperCase();
  if (!SKU.test(sku)) return { failed: "sku is not a valid SKU (letters, digits, . _ -, up to 40)." };
  if (!WHOLE.test(f.counted ?? "")) return { failed: `counted for ${sku} must be a whole number of 0 or more.` };
  const note = f.note ?? "";
  return { sku, counted: Number(f.counted), note: note === "" ? null : note };
}

async function writePrice(tx: Tx, p: PriceRow): Promise<RowOutcome> {
  const supplier = await supplierByName(tx, p.supplier);
  // Supplier names are the company's own data, but they come from the file here: not quoted back.
  if (!supplier) return { failed: "No supplier with that name. Add it with upsert_supplier first, then import this row again." };
  const product = (await productsBySku(tx, [p.sku])).get(p.sku);
  if (!product) return { failed: `No product ${skuText(p.sku)}. Add it with upsert_product first.` };
  if (!product.active) return { failed: `${p.sku} is archived. Restore it with upsert_product first.` };
  await tx.queryForCompany(
    `insert into supplier_products (org_id, supplier_id, product_id, unit_price, min_order_qty, supplier_sku)
     values ($1, $2, $3, $4, coalesce($5, 1), $6)
     on conflict (org_id, supplier_id, product_id) do update
       set unit_price = excluded.unit_price,
           min_order_qty = coalesce($5, supplier_products.min_order_qty),
           supplier_sku = coalesce(excluded.supplier_sku, supplier_products.supplier_sku)`,
    [supplier.supplierId, product.productId, p.unitPrice, p.minOrderQty, p.supplierSku],
  );
  return { eventId: null };
}

async function writeCount(tx: Tx, tenant: TenantContext, body: Message, rowNo: number, c: CountRow, threshold: number | null): Promise<RowOutcome> {
  const product = (await productsBySku(tx, [c.sku])).get(c.sku);
  if (!product) return { failed: `No product ${skuText(c.sku)}. Add it with upsert_product first.` };
  if (!product.active) return { failed: `${c.sku} is archived. Restore it with upsert_product before counting it.` };
  const before = await onHand(tx, product.productId);
  const delta = c.counted - before;
  if (delta === 0) return { eventId: null }; // the count matches: nothing to record
  if (threshold !== null && Math.abs(delta) > threshold) {
    return { failed: `Counting ${c.sku} as ${c.counted} changes stock by ${delta} (more than the company's threshold of ${threshold}); only a manager can import that.` };
  }
  const recorded = await insertMovement(tx, {
    productId: product.productId,
    qtyDelta: delta,
    reason: "count",
    key: `import:${body.importId}:${rowNo}`,
    note: c.note,
    userId: tenant.userId,
  });
  if (!recorded || delta > 0) return { eventId: null };
  const [levels] = await tx.queryForCompany(`select reorder_point from products where org_id = $1 and product_id = $2`, [product.productId]);
  const reorderPoint = Number(levels!.reorder_point);
  if (c.counted > reorderPoint) return { eventId: null };
  const event = await recordEvent(tx, tenant.orgId, "stock.low", {
    sku: c.sku,
    productName: product.name.slice(0, 120),
    onHand: c.counted,
    reorderPoint,
    day: new Date().toISOString().slice(0, 10),
  });
  return { eventId: event.created ? event.eventId : null };
}

async function recordFailures(tx: Tx, importId: string, failures: { row: number; reason: string }[]): Promise<void> {
  if (failures.length === 0) return;
  await tx.queryForCompany(
    `insert into import_row_errors (org_id, import_id, row_number, reason)
     select $1, $2::uuid, f.row, left(f.reason, 300) from json_to_recordset($3::json) as f (row int, reason text)
     on conflict do nothing`,
    [importId, JSON.stringify(failures)],
  );
}

/** Marks this message done and updates the import's status: running, or finished once every message is done. */
async function finishBatch(tx: Tx, body: Message, rowsOk: number): Promise<void> {
  await tx.queryForCompany(
    "insert into import_batches (org_id, import_id, batch_no, rows_ok) values ($1, $2::uuid, $3, $4) on conflict do nothing",
    [body.importId, body.batchNo, rowsOk],
  );
  await tx.queryForCompany(
    `update imports i
        set status = case
              when (select count(*) from import_batches b where b.org_id = i.org_id and b.import_id = i.import_id) < i.batches_total then 'running'
              when exists (select 1 from import_row_errors e where e.org_id = i.org_id and e.import_id = i.import_id) then 'done_with_errors'
              else 'done' end,
            finished_at = case
              when (select count(*) from import_batches b where b.org_id = i.org_id and b.import_id = i.import_id) < i.batches_total then null
              else now() end
      where i.org_id = $1 and i.import_id = $2::uuid and i.status in ('queued', 'running')`,
    [body.importId],
  );
}
