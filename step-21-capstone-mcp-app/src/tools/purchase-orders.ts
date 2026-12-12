import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { productsBySku, supplierByName, similarSuppliers } from "../db/inventory";
import {
  anythingReceived,
  createPurchaseOrder,
  getPurchaseOrder,
  listPurchaseOrders,
  poHeader,
  receivableLines,
  receiptSeen,
  receiveLine,
  reorderCandidates,
  setStatus,
  settleReceiptStatus,
  supplierPrices,
  type PoHeader,
} from "../db/purchase-orders";
import { forTenant, type Tx } from "../db/tenant";
import { publishEvent } from "../events/emit";
import { recordEvent } from "../events/log";
import { plainLine } from "../schemas/plain-text";
import {
  ListPurchaseOrdersOutput,
  Money,
  Page,
  PageSize,
  PoNumber,
  PoStatus,
  PurchaseOrder,
  Quantity,
  Sku,
  SuggestReordersOutput,
  SupplierName,
} from "../schemas/inventory";
import { getTenant, hasRole, type TenantContext } from "../tenant/context";
import { loadSettings } from "./company-settings";
import { roleRequired, toolError, withStorageErrors, type ToolErrorResult } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { WIDGETS } from "../widgets/resources";
import { markdownTable } from "./table";
import { quoted } from "./text";

// Purchase orders, from a suggestion to goods on the shelf:
//   suggest_reorders -> create_purchase_order (draft) -> submit_purchase_order
//   -> approve_purchase_order (manager, confirmed: it commits the spend)
//   -> receive_purchase_order (stock goes up), or cancel_purchase_order.
// Every tool returns the whole order (a "PO card"), so the model and, later,
// the PO card widget always show the order as it now is.

const PO_COLUMNS = ["po_number", "supplier", "status", "lines", "total", "created_at"];

function card(order: PurchaseOrder, lead: string) {
  const lines = order.lines.map((l) => ({ ...l, received: `${l.qty_received}/${l.qty_ordered}` }));
  const text =
    `${lead}\n${order.po_number} to ${quoted(order.supplier)}: ${order.status}, total ${order.total}${order.currency ? ` ${order.currency}` : ""}` +
    `${order.created_by_you ? " (created by you)" : ""}.\n${markdownTable(["line_no", "sku", "name", "received", "unit_price", "line_total"], lines)}` +
    (order.notes ? `\nNotes: ${quoted(order.notes)}` : "") +
    (order.next_steps.length > 0 ? `\nNext: ${order.next_steps.join("; ")}.` : "");
  return { content: [{ type: "text" as const, text }], structuredContent: order };
}

async function currencyOf(tenant: TenantContext): Promise<string | null> {
  return (await loadSettings(tenant))?.currency ?? null;
}

async function poNotFound(tx: Tx, poNumber: string): Promise<ToolErrorResult> {
  const [latest] = await tx.queryForCompany(`select po_number from purchase_orders where org_id = $1 order by created_at desc limit 1`);
  return toolError(
    `There is no purchase order ${poNumber} in this company.` +
      (latest ? ` The newest is ${String(latest.po_number)}; list_purchase_orders shows them all.` : " This company has no purchase orders yet.") +
      " Nothing was changed.",
  );
}

/** Reads the order as it now is, in its own read transaction (after a write has committed). */
async function readCard(tenant: TenantContext, poNumber: string, lead: string) {
  const currency = await currencyOf(tenant);
  const order = await forTenant(tenant, "read", (tx) => getPurchaseOrder(tx, poNumber, tenant, currency));
  return card(order!, lead);
}

/** A status the action can't start from: says what the order is, and what can be done. */
function wrongStatus(header: PoHeader, action: string, allowed: string): ToolErrorResult {
  return toolError(`${header.poNumber} is ${header.status}, so it can't be ${action} (only ${allowed} orders can). Call get_purchase_order to see what can happen next. Nothing was changed.`);
}

export function registerPurchaseOrderTools(server: McpServer): void {
  // --- reading --------------------------------------------------------------------

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "Shows the STOCK TABLE screen in order mode: the company's purchase orders, newest first, with supplier, " +
        "status, lines and total, and a button to open each. Pick it for questions about several orders: 'what's " +
        "waiting for approval?' (status submitted), 'what's still to arrive?' (status approved), 'our orders from " +
        "Atlas'. For ONE order, use get_purchase_order (the PO card). Paged.",
      inputSchema: z.object({
        status: PoStatus.optional(),
        supplier: SupplierName.optional().describe("Only this supplier's orders: the full name, any case."),
        page: Page,
        page_size: PageSize,
      }),
      outputSchema: ListPurchaseOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    async ({ status, supplier, page, page_size }, ctx) =>
      withStorageErrors("list_purchase_orders", "Try again in a moment.", async () => {
        const { rows, total } = await forTenant(getTenant(ctx), "read", (tx) => listPurchaseOrders(tx, { status, supplier }, page, page_size));
        const has_more = page * page_size < total;
        const which = [status, supplier ? `from ${quoted(supplier)}` : null].filter(Boolean).join(" ");
        const text =
          rows.length === 0
            ? `No ${which ? `${which} ` : ""}purchase orders${page > 1 ? ` on page ${page}` : ""}.`
            : `${total} ${which ? `${which} ` : ""}purchase order${total === 1 ? "" : "s"}; page ${page}:\n${markdownTable(PO_COLUMNS, rows)}` +
              (has_more ? `\n\nMore on page ${page + 1}.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: { orders: rows, page, has_more, total } };
      }),
  );

  server.registerTool(
    "get_purchase_order",
    {
      title: "Get a purchase order",
      description:
        "Shows the PO CARD screen for ONE purchase order (such as PO-1042): supplier, status timeline, lines with " +
        "quantities ordered and received, total, and the actions the user may take now. Pick it whenever the user talks " +
        "about one order: 'show PO-1042', 'where is the Indus Dairy order?', before approving or receiving it. For " +
        "several orders use list_purchase_orders.",
      inputSchema: z.object({ po_number: PoNumber }),
      outputSchema: PurchaseOrder,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ po_number }, ctx) =>
      withStorageErrors("get_purchase_order", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const currency = await currencyOf(tenant);
        return forTenant(tenant, "read", async (tx) => {
          const order = await getPurchaseOrder(tx, po_number, tenant, currency);
          return order ? card(order, `Purchase order ${po_number}:`) : poNotFound(tx, po_number);
        });
      }),
  );

  server.registerTool(
    "suggest_reorders",
    {
      title: "Suggest reorders",
      description:
        "Shows the REORDER FORM screen: what to order, grouped by supplier, with editable quantities and a button per " +
        "supplier that creates a draft purchase order. It suggests every active product whose stock on hand plus stock " +
        "already on order (drafts included) is at or below its reorder point, with a quantity rounded up to the " +
        "supplier's minimum, at the supplier's price. Pick it to DECIDE or START buying: 'what should we reorder?', " +
        "'top up the low stock', after a stock.low event. Changes nothing by itself. Just to see what is low, use " +
        "list_stock with low_only. Before suggesting, follow the company's playbook: load the company-playbook skill, or " +
        "call get_reorder_playbook in apps without skills.",
      inputSchema: z.object({ supplier: SupplierName.optional().describe("Only this supplier: the full name, any case.") }),
      outputSchema: SuggestReordersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
    },
    async ({ supplier }, ctx) =>
      withStorageErrors("suggest_reorders", "Try again in a moment.", async () => {
        const rows = await forTenant(getTenant(ctx), "read", (tx) => reorderCandidates(tx, supplier));
        const groups = new Map<string, z.infer<typeof SuggestReordersOutput>["suppliers"][number]>();
        const without: string[] = [];
        for (const r of rows) {
          if (r.supplier === null) {
            without.push(String(r.sku));
            continue;
          }
          const shortfall = Number(r.reorder_point) - (Number(r.on_hand) + Number(r.on_order)) + 1;
          const min = Number(r.min_order_qty);
          const wanted = Math.max(Number(r.reorder_qty), shortfall, 1);
          const qty = Math.ceil(wanted / min) * min;
          const name = String(r.supplier);
          const group = groups.get(name) ?? { supplier: name, lead_time_days: Number(r.lead_time_days), lines: [], total: 0 };
          group.lines.push({
            sku: String(r.sku),
            name: String(r.name),
            on_hand: Number(r.on_hand),
            on_order: Number(r.on_order),
            reorder_point: Number(r.reorder_point),
            suggested_qty: qty,
            unit_price: Number(r.unit_price),
          });
          group.total = Math.round((group.total + qty * Number(r.unit_price)) * 100) / 100;
          groups.set(name, group);
        }
        const suppliers = [...groups.values()];
        const text =
          suppliers.length === 0 && without.length === 0
            ? "Nothing needs ordering: every product is above its reorder point once stock on order is counted."
            : suppliers
                .map((g) => `${quoted(g.supplier)} (lead time ${g.lead_time_days} days, total ${g.total}):\n${markdownTable(["sku", "name", "on_hand", "on_order", "reorder_point", "suggested_qty", "unit_price"], g.lines)}`)
                .join("\n\n") + (without.length > 0 ? `\n\nLow but with no preferred supplier: ${without.join(", ")}.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: { suppliers, without_supplier: without } };
      }),
  );

  // --- creating and moving an order along --------------------------------------------

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a draft purchase order",
      description:
        "Creates a DRAFT purchase order to one supplier, numbered automatically (PO-1001, PO-1002...), and shows it on " +
        "the PO CARD. A draft commits no money: it must be submitted (submit_purchase_order) and approved by a manager. " +
        "Each line is a SKU and a quantity; the price defaults to the supplier's price list, else the product's cost. " +
        "Anyone in the company may create one. Pick it when the user asks to order specific items; when they ask what " +
        "to order, use suggest_reorders first. Follow the company's playbook rules (company-playbook skill, or " +
        "get_reorder_playbook). Each call creates a new order, so to retry, check list_purchase_orders first.",
      inputSchema: z.object({
        supplier: SupplierName.describe("The supplier's name, any case."),
        lines: z
          .array(z.object({ sku: Sku, qty: Quantity.describe("Units to order."), unit_price: Money.optional().describe("Leave out to use the supplier's price.") }))
          .min(1)
          .max(50)
          .refine((lines) => new Set(lines.map((l) => l.sku)).size === lines.length, "Each SKU may appear once: add the quantities together."),
        notes: plainLine(2, 500).optional().describe("Instructions for the supplier, such as a delivery time."),
        expected_date: z.iso.date().optional().describe("When the goods should arrive, YYYY-MM-DD."),
      }),
      outputSchema: PurchaseOrder,
      // Adds a new order each time: not idempotent, and it overwrites nothing.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ supplier, lines, notes, expected_date }, ctx) => {
      const limited = await checkWriteLimit("create_purchase_order", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      return withStorageErrors("create_purchase_order", "Check list_purchase_orders before trying again, in case it was created.", async () => {
        const created = await forTenant(tenant, "write", async (tx) => {
          const found = await supplierByName(tx, supplier);
          if (!found) {
            const similar = await similarSuppliers(tx, supplier);
            return toolError(
              `There is no supplier called ${quoted(supplier)}.` + (similar.length > 0 ? ` Did you mean ${similar.map((s) => quoted(s)).join(", ")}?` : "") + " Nothing was created.",
            );
          }
          const products = await productsBySku(tx, lines.map((l) => l.sku));
          const missing = lines.filter((l) => !products.get(l.sku)?.active).map((l) => l.sku);
          if (missing.length > 0) return toolError(`Not in the active catalog: ${missing.join(", ")}. Check the SKUs with list_stock. Nothing was created.`);
          const prices = await supplierPrices(tx, found.supplierId, [...products.values()].map((p) => p.productId));
          const priced = lines.map((l) => {
            const product = products.get(l.sku)!;
            return { productId: product.productId, qty: l.qty, unitPrice: l.unit_price ?? prices.get(product.productId)?.unitPrice ?? product.unitCost };
          });
          return createPurchaseOrder(tx, { supplierId: found.supplierId, lines: priced, notes: notes ?? null, expectedDate: expected_date ?? null, userId: tenant.userId });
        });
        if (typeof created !== "string") return created;
        return readCard(tenant, created, `Created draft ${created}. Submit it with submit_purchase_order when it's ready.`);
      });
    },
  );

  server.registerTool(
    "submit_purchase_order",
    {
      title: "Submit a purchase order for approval",
      description:
        "Sends a draft purchase order for a manager's approval, and shows it on the PO CARD. Anyone in the company may " +
        "submit. Submitting an order that is already submitted changes nothing.",
      inputSchema: z.object({ po_number: PoNumber }),
      outputSchema: PurchaseOrder,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ po_number }, ctx) => {
      const limited = await checkWriteLimit("submit_purchase_order", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      return withStorageErrors("submit_purchase_order", "Try again in a moment.", async () => {
        const result = await forTenant(tenant, "write", async (tx) => {
          const header = await poHeader(tx, po_number, true);
          if (!header) return poNotFound(tx, po_number);
          if (header.status === "submitted") return "unchanged" as const;
          if (header.status !== "draft") return wrongStatus(header, "submitted", "draft");
          await setStatus(tx, header.poId, "submitted", tenant.userId);
          return "submitted" as const;
        });
        if (typeof result !== "string") return result;
        return readCard(tenant, po_number, result === "unchanged" ? `${po_number} was already submitted.` : `Submitted ${po_number}; a manager can now approve it.`);
      });
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order (manager)",
      description:
        "Approves a submitted purchase order, which commits the company to the spend, and shows it on the PO CARD. Only " +
        "a manager or the owner may approve, and it first asks the user to confirm by typing APPROVE (a form, or a " +
        "second call with confirmation_token), saying plainly if they created the order themselves. Approving an order " +
        "that is already approved changes nothing. Subscribers get a po.approved event.",
      inputSchema: z.object({ po_number: PoNumber, ...ConfirmationFields }),
      outputSchema: PurchaseOrder,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit("approve_purchase_order", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "approve purchase orders");
      return withStorageErrors("approve_purchase_order", "Nothing was approved. Try again in a moment.", async () => {
        const po = input.po_number;
        const header = await forTenant(tenant, "read", async (tx) => (await poHeader(tx, po)) ?? poNotFound(tx, po));
        if ("isError" in header) return header;
        if (header.status === "approved") return readCard(tenant, po, `${po} was already approved.`);
        if (header.status !== "submitted") return wrongStatus(header, "approved", "submitted");

        const currency = await currencyOf(tenant);
        const self = header.createdBy === tenant.userId ? " You created this order yourself, so nobody else has checked it." : "";
        const gate = await confirmBeforeActing(ctx, {
          tool: "approve_purchase_order",
          args: input,
          summary: `This will approve ${po} to ${quoted(header.supplier)} for ${header.total}${currency ? ` ${currency}` : ""}, committing the company to the spend.${self}`,
          word: "APPROVE",
        });
        if (gate) return gate;

        const outcome = await forTenant(tenant, "write", async (tx) => {
          // Checked again under a lock: the order may have changed while the user confirmed.
          const now = (await poHeader(tx, po, true))!;
          if (now.status !== "submitted") return wrongStatus(now, "approved", "submitted");
          await setStatus(tx, now.poId, "approved", tenant.userId);
          const event = await recordEvent(tx, tenant.orgId, "po.approved", {
            poNumber: po,
            supplierName: now.supplier.slice(0, 120),
            total: Math.round(now.total * 100) / 100,
            currency,
          });
          return { eventId: event.created ? event.eventId : null };
        });
        if ("isError" in outcome) return outcome;
        if (outcome.eventId) await publishEvent(tenant, outcome.eventId);
        return readCard(tenant, po, `Approved ${po}. Send it to the supplier, then record the delivery with receive_purchase_order.`);
      });
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order (manager)",
      description:
        "Cancels a purchase order that is a draft, submitted, or approved with nothing received yet, and shows it on " +
        "the PO CARD. The order stays on record as cancelled. Only a manager or the owner may cancel; ask the user for " +
        "a reason, and it first asks them to confirm by typing CANCEL (a form, or a second call with " +
        "confirmation_token). Cancelling a cancelled order changes nothing.",
      inputSchema: z.object({
        po_number: PoNumber,
        reason: plainLine(3, 200).describe("Why, in a few words. Kept with the order."),
        ...ConfirmationFields,
      }),
      outputSchema: PurchaseOrder,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit("cancel_purchase_order", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "cancel purchase orders");
      return withStorageErrors("cancel_purchase_order", "Nothing was cancelled. Try again in a moment.", async () => {
        const po = input.po_number;
        // Read first (no lock in a read-only transaction), then again under a lock when writing.
        const check = async (tx: Tx, lock: boolean) => {
          const header = await poHeader(tx, po, lock);
          if (!header) return poNotFound(tx, po);
          if (header.status === "cancelled") return "unchanged" as const;
          if (!["draft", "submitted", "approved"].includes(header.status) || (await anythingReceived(tx, header.poId))) {
            return wrongStatus(header, "cancelled", "draft, submitted or approved-with-nothing-received");
          }
          return header;
        };
        const first = await forTenant(tenant, "read", (tx) => check(tx, false));
        if (first === "unchanged") return readCard(tenant, po, `${po} was already cancelled.`);
        if ("isError" in first) return first;

        const gate = await confirmBeforeActing(ctx, {
          tool: "cancel_purchase_order",
          args: input,
          summary: `This will cancel ${po} to ${quoted(first.supplier)} (${first.status}, total ${first.total}). Reason: ${quoted(input.reason)}.`,
          word: "CANCEL",
        });
        if (gate) return gate;

        const done = await forTenant(tenant, "write", async (tx) => {
          const now = await check(tx, true);
          if (now === "unchanged" || "isError" in now) return now;
          await setStatus(tx, now.poId, "cancelled", tenant.userId, input.reason);
          return "cancelled" as const;
        });
        if (typeof done !== "string") return done;
        return readCard(tenant, po, done === "unchanged" ? `${po} was already cancelled.` : `Cancelled ${po}.`);
      });
    },
  );

  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive goods against a purchase order",
      description:
        "Records goods that arrived for an approved purchase order, and shows it on the PO CARD: each line is a SKU and " +
        "the quantity received now, which goes into stock. Partial deliveries are fine; the order becomes received when " +
        "every line is complete. Anyone in the company may receive. receipt_key names this delivery (such as the " +
        "delivery note number): the same receipt_key again records nothing new, so a retry is safe. Pick it for 'the " +
        "Atlas delivery arrived'. Subscribers get a delivery.received event.",
      inputSchema: z.object({
        po_number: PoNumber,
        lines: z
          .array(z.object({ sku: Sku, qty: Quantity.describe("Units received in this delivery.") }))
          .min(1)
          .max(50)
          .refine((lines) => new Set(lines.map((l) => l.sku)).size === lines.length, "Each SKU may appear once."),
        receipt_key: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,64}$/, "Letters, digits, dashes or underscores, such as the delivery note number DN-5531.")
          .describe("Names this delivery, such as the delivery note number."),
      }),
      outputSchema: PurchaseOrder,
      // The same receipt_key twice records one delivery.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ po_number, lines, receipt_key }, ctx) => {
      const limited = await checkWriteLimit("receive_purchase_order", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      return withStorageErrors("receive_purchase_order", "Try again with the same receipt_key: it won't be counted twice.", async () => {
        const outcome = await forTenant(tenant, "write", async (tx) => {
          const header = await poHeader(tx, po_number, true);
          if (!header) return poNotFound(tx, po_number);
          if (await receiptSeen(tx, po_number, receipt_key)) return { repeat: true as const, eventId: null };
          if (header.status !== "approved" && header.status !== "partially_received") {
            return wrongStatus(header, "received", "approved or partially received");
          }
          const receivable = await receivableLines(tx, header.poId);
          const problems: string[] = [];
          for (const l of lines) {
            const line = receivable.get(l.sku);
            if (!line) problems.push(`${l.sku} isn't on ${po_number}`);
            else if (l.qty > line.remaining) problems.push(`${l.sku}: only ${line.remaining} still to come, not ${l.qty}`);
          }
          if (problems.length > 0) return toolError(`${problems.join("; ")}. Nothing was received. Check the order with get_purchase_order.`);
          for (const l of lines) await receiveLine(tx, header.poId, po_number, receipt_key, receivable.get(l.sku)!, l.qty, tenant.userId);
          const status = await settleReceiptStatus(tx, header.poId);
          const event = await recordEvent(tx, tenant.orgId, "delivery.received", {
            poNumber: po_number,
            supplierName: header.supplier.slice(0, 120),
            receiptKey: receipt_key,
            complete: status === "received",
          });
          return { repeat: false as const, eventId: event.created ? event.eventId : null };
        });
        if ("isError" in outcome) return outcome;
        if (outcome.eventId) await publishEvent(tenant, outcome.eventId);
        return readCard(
          tenant,
          po_number,
          outcome.repeat ? `Receipt ${receipt_key} was already recorded for ${po_number}; nothing new was added.` : `Received ${lines.length} line${lines.length === 1 ? "" : "s"} on ${po_number}.`,
        );
      });
    },
  );
}

