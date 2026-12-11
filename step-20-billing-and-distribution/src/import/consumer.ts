import { z } from "zod";
import { createOrder, OrderRejected } from "../db/create-order";
import { forTenant, type Tx } from "../db/tenant";
import { describeForLog } from "../log";
import { type ImportLine, ImportMessage, type ImportOrder } from "./message";
import { orderDateProblem } from "../tools/save-order";
import { type Refusal, resolveTenant, type TenantContext } from "../tenant/context";
import { companyUsage } from "../billing/company-usage-stub";
import { serviceIdentity } from "../tenant/service";
import { isCurrentMonth, monthOf, publish } from "../events/emit";
import { tenantEnvelope } from "../tenant/names";
import { isPlainLine } from "../tools/text";
import { log } from "../observability/log";

// The CONSUMER side of the import queue (step 12). Cloudflare calls the
// Worker's queue() handler (src/index.ts) with a batch of messages from
// order-imports; each message carries some whole orders of one import.
//
// Delivery is AT LEAST ONCE: a message can arrive twice (or out of order), so
// every message is written so that doing it again changes nothing:
//   - its orders and an import_batches row ("this message is done") are
//     written in ONE transaction: all of it, or none of it;
//   - a message whose import_batches row exists is skipped;
//   - each order carries its import ID and CSV line, unique per company in
//     the database, so even two copies running at once can't both insert it.
//
// What retries and what doesn't:
//   - Bad DATA (unknown product, bad date, quantity 0...) never retries: it
//     would fail the same way every time. The rows are recorded with a reason
//     in import_row_errors, and the message is acked.
//   - A refusal (the user is no longer an admin of the company) never retries
//     either: the import is marked refused, with the reason, and nothing is written.
//   - A passing failure (Neon waking up, a timeout, a dropped connection) is
//     retried later with msg.retry(), waiting longer each time. On the last
//     try the rows are recorded as failed first, then the message goes to the
//     dead-letter queue (order-imports-dlq), so the import still finishes.

/** Must match max_retries for order-imports in wrangler.jsonc. A message is tried 1 + MAX_RETRIES times. */
export const MAX_RETRIES = 5;

/** What the consumer needs from a queue message: a structural type, so tests can pass their own. */
export type QueueMessage = {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

/** Handles every message of one batch, one at a time. Never throws: each message is acked or retried on its own. */
export async function consumeOrderImports(messages: readonly QueueMessage[], authDb: D1Database): Promise<void> {
  for (const message of messages) {
    try {
      await handleMessage(message, authDb);
      message.ack();
    } catch (error) {
      await retryLater(message, authDb, error);
    }
  }
}

/** 30 s, 60 s, 120 s ... at most 10 minutes: a database that is waking up gets time to do so. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);
}

async function retryLater(message: QueueMessage, authDb: D1Database, error: unknown): Promise<void> {
  const parsed = ImportMessage.safeParse(message.body);
  const lastTry = message.attempts > MAX_RETRIES;
  log.error("order import: a message failed", {
    messageId: message.id,
    attempts: message.attempts,
    lastTry,
    requestId: parsed.success ? parsed.data.envelope.requestId : undefined,
    ...describeForLog(error),
  });
  if (lastTry && parsed.success) {
    // Out of retries: record its rows as failed (and the batch as finished),
    // so get_import_status tells the truth and the import can still finish.
    // If even this fails, the message still goes to the DLQ for a person to look at.
    try {
      const tenant = await companyIdentity(authDb, parsed.data);
      if (tenant) {
        await forTenant(tenant, "write", async (tx) => {
          const reason = `Could not be written after ${MAX_RETRIES + 1} tries (a database problem, not the data). Import these lines again.`;
          await recordFailures(tx, parsed.data.importId, parsed.data.orders.flatMap((o) => o.lines.map((l) => ({ row: l.row, reason }))));
          await finishBatch(tx, parsed.data);
        });
      }
    } catch (recordError) {
      log.error("order import: could not record a failed message", describeForLog(recordError));
    }
  }
  // After the last try, Cloudflare moves the message to order-imports-dlq.
  message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
}

// --------------------------------------------------------------------------

async function handleMessage(message: QueueMessage, authDb: D1Database): Promise<void> {
  const parsed = ImportMessage.safeParse(message.body);
  if (!parsed.success) {
    // Not a message this code can read: retrying won't change that. Nothing
    // of the body goes to the logs (it holds customers' data).
    log.error("order import: unreadable message dropped", { messageId: message.id, issues: parsed.error.issues.length });
    return;
  }
  const body = parsed.data;

  // Authority at run time: the user who started the import must STILL be a
  // member of the company AND still an admin, checked in D1 right now, before
  // every message. The envelope says who asked; it never proves they still may.
  const resolved = await resolveTenant(authDb, body.envelope);
  if (!resolved.ok || resolved.tenant.role !== "admin") {
    const reason = resolved.ok ? "demoted" : resolved.refusal;
    await refuse(authDb, body, reason);
    return;
  }
  const tenant: TenantContext = { ...resolved.tenant, requestId: body.envelope.requestId };

  // Step 20: the plan at run time, too. If the company's plan went down after
  // this import was queued (a cancellation), stop: the rest isn't imported on
  // a plan the company no longer pays for. Asked of its CompanyUsage object,
  // named from the company the membership check just confirmed.
  if (body.startedAt !== undefined && (await companyUsage(tenant).planEndedSince(body.startedAt))) {
    await refuse(authDb, body, "plan_ended");
    return;
  }

  await forTenant(tenant, "write", (tx) => writeMessage(tx, tenant, body));

  // Imported orders emit no order.created (an import can hold hundreds), but
  // they do count towards the monthly target: if any is dated this month, ask
  // the events queue to check it (step 15). The check is idempotent, so a
  // repeated message asking again changes nothing.
  const months = new Set(body.orders.map((order) => monthOf(order.lines[0]!.orderDate)));
  const current = [...months].filter((month) => isCurrentMonth(month));
  await publish(
    current.map((month) => ({ v: 1 as const, kind: "threshold.check" as const, envelope: tenantEnvelope(tenant), month })),
    tenant,
  );
}

const REFUSAL_REASON: Record<Refusal | "demoted" | "plan_ended", string> = {
  plan_ended: "The company's plan changed to one without this import after it started, so the remaining lines were not imported. An admin can change the plan and import them again.",
  not_a_member: "The user who started this import is no longer a member of the company, so the remaining lines were not imported.",
  demoted: "The user who started this import is no longer a company admin, so the remaining lines were not imported.",
  unknown_role: "The user who started this import no longer has a role this server knows, so the remaining lines were not imported.",
  no_company_in_token: "The import's message did not name a valid company and user, so nothing was imported.",
  company_not_set_up: "The company is not set up on this server, so nothing was imported.",
};

/**
 * Marks the import refused, with the reason, and writes nothing else. This
 * write is not made for the user (who may no longer belong to the company):
 * it runs as the import service, scoped to the company the message names, and
 * only updates the import's own record. The log says so.
 */
async function refuse(authDb: D1Database, body: ImportMessage, reason: Refusal | "demoted" | "plan_ended"): Promise<void> {
  log.warn("order import refused", {
    actor: "service:order-imports",
    onBehalfOf: body.envelope.userId,
    orgId: body.envelope.orgId,
    requestId: body.envelope.requestId,
    importId: body.importId,
    reason,
  });
  const company = await companyIdentity(authDb, body);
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

/** The import service's own least-role identity for this company (src/tenant/service.ts). */
function companyIdentity(authDb: D1Database, body: ImportMessage): Promise<TenantContext | null> {
  return serviceIdentity(authDb, body.envelope);
}

// --------------------------------------------------------------------------

/** Writes one message inside the company's transaction. Throws only for passing failures (to be retried). */
async function writeMessage(tx: Tx, tenant: TenantContext, body: ImportMessage): Promise<void> {
  // The import must be this company's (row-level security and org_id both say
  // so) and this user's. Locked, so two messages of one import update its
  // status one after the other.
  const [found] = await tx.queryForCompany(
    "select status, created_by from imports where org_id = $1 and import_id = $2::uuid for update",
    [body.importId],
  );
  if (!found || found.created_by !== tenant.userId) {
    // An import ID from another company (or another user): write nothing at all.
    log.warn("order import: message for an unknown import ignored", { requestId: tenant.requestId, importId: body.importId });
    return;
  }
  if (["done", "done_with_errors", "refused", "failed"].includes(String(found.status))) return;

  const [done] = await tx.queryForCompany(
    "select 1 from import_batches where org_id = $1 and import_id = $2::uuid and batch_no = $3",
    [body.importId, body.batchNo],
  );
  if (done) return; // this message was already written: a repeated delivery

  for (const order of body.orders) await writeOrder(tx, body.importId, order);
  await finishBatch(tx, body);
}

/** Writes one order, or records why its lines can't be imported. A savepoint keeps one bad order from undoing the others. */
async function writeOrder(tx: Tx, importId: string, order: ImportOrder): Promise<void> {
  const problems = orderProblems(order);
  if (problems.length > 0) {
    await recordFailures(tx, importId, problems);
    return;
  }
  const first = order.lines[0]!;
  await tx.query("savepoint import_order");
  try {
    await createOrder(tx, {
      customer: first.customerEmail,
      items: order.lines.map((l) => ({ product: l.product, quantity: Number(l.quantity) })),
      orderDate: first.orderDate,
      source: { importId, row: first.row, ref: order.ref },
      // The order's note is its first line's (checked in lineProblem, stored as data).
      ...(first.note ? { note: first.note } : {}),
    });
    await tx.query("release savepoint import_order");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const constraint = (error as { constraint?: unknown }).constraint;
    if (code === "23505" && constraint === "orders_import_source") {
      // Another copy of this message wrote the order first: already done.
      await tx.query("rollback to savepoint import_order");
      return;
    }
    let reason: string | null = null;
    if (error instanceof OrderRejected) reason = error.message;
    else if (code === "23503") reason = "A customer or product changed while the order was being written.";
    else if (code === "23514") reason = "The database refused one of the values (for example a date before 2000).";
    if (reason === null) throw error; // a passing failure: the whole message is retried
    await tx.query("rollback to savepoint import_order");
    await recordFailures(tx, importId, order.lines.map((l) => ({ row: l.row, reason: `Order ${order.ref}: ${reason}` })));
  }
}

const Email = z.email();

/** Every line's problem, checked without the database. One bad line stops its whole order, and the other lines say why. */
export function orderProblems(order: ImportOrder): { row: number; reason: string }[] {
  const first = order.lines[0]!;
  const seen = new Map<string, number>();
  const bad = new Map<number, string>();
  for (const line of order.lines) {
    const problem = lineProblem(line, order, first, seen);
    if (problem) bad.set(line.row, problem);
  }
  if (bad.size === 0) return [];
  const firstBad = Math.min(...bad.keys());
  return order.lines.map((l) => ({
    row: l.row,
    reason: bad.get(l.row) ?? `Not imported, because line ${firstBad} of the same order (${order.ref}) was rejected.`,
  }));
}

function lineProblem(line: ImportLine, order: ImportOrder, first: ImportLine, seen: Map<string, number>): string | null {
  if (line.problem) return `The line ${line.problem}.`;
  if (order.ref === "") return "order_ref is empty. Give every line the reference of the order it belongs to.";
  // Step 16: CSV text is data from whoever made the file. Hidden characters
  // (control, zero-width, right-to-left) could hide words from the person
  // reading it, so a line carrying any is refused, and the reason never quotes it.
  for (const [column, value] of [["order_ref", order.ref], ["customer_email", line.customerEmail], ["product", line.product], ["note", line.note ?? ""]] as const) {
    if (!isPlainLine(value)) return `${column} contains line breaks, tabs, control or invisible characters. Use plain text.`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(line.orderDate) || Number.isNaN(Date.parse(`${line.orderDate}T00:00:00Z`)) ||
      new Date(`${line.orderDate}T00:00:00Z`).toISOString().slice(0, 10) !== line.orderDate) {
    return `order_date "${line.orderDate}" is not a date in YYYY-MM-DD form.`;
  }
  const dateProblem = orderDateProblem(line.orderDate);
  if (dateProblem) return dateProblem.replace(" Nothing was saved.", "");
  if (!Email.safeParse(line.customerEmail).success) return `customer_email "${line.customerEmail}" is not an email address.`;
  if (line.product === "" || line.product.length > 100) return "product is empty or longer than 100 characters.";
  if (!/^\d+$/.test(line.quantity) || Number(line.quantity) < 1 || Number(line.quantity) > 10_000) {
    return `quantity "${line.quantity}" must be a whole number from 1 to 10,000.`;
  }
  if (line !== first && (line.orderDate !== first.orderDate || line.customerEmail.toLowerCase() !== first.customerEmail.toLowerCase())) {
    return `Order ${order.ref} has a different order_date or customer_email here than on line ${first.row}. Every line of an order must match.`;
  }
  const key = line.product.toLowerCase();
  const earlier = seen.get(key);
  if (earlier !== undefined) return `Repeats product "${line.product}" from line ${earlier} of the same order. Put the total quantity on one line.`;
  seen.set(key, line.row);
  return null;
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
async function finishBatch(tx: Tx, body: ImportMessage): Promise<void> {
  await tx.queryForCompany(
    "insert into import_batches (org_id, import_id, batch_no) values ($1, $2::uuid, $3) on conflict do nothing",
    [body.importId, body.batchNo],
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
