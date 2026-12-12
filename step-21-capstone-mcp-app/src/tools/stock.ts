import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import {
  archiveProduct,
  getProduct,
  insertMovement,
  listStock,
  movementByKey,
  onHand,
  productsBySku,
  setSupplierPrice,
  similarSkus,
  supplierByName,
  upsertProduct,
} from "../db/inventory";
import { forTenant, type Tx } from "../db/tenant";
import { publishEvent } from "../events/emit";
import { recordEvent } from "../events/log";
import { plainLine } from "../schemas/plain-text";
import { IdempotencyKey, ListStockOutput, Money, MovementResult, Page, PageSize, Product, Sku, SupplierName } from "../schemas/inventory";
import { getTenant, hasRole } from "../tenant/context";
import { loadSettings } from "./company-settings";
import { roleRequired, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { WIDGETS } from "../widgets/resources";
import { markdownTable } from "./table";
import { quoted } from "./text";

// Products and stock: what the company holds, and every change to it.
// Stock on hand is never typed in: it is the sum of the ledger
// (stock_movements), so each change is one movement with a reason.

const STOCK_COLUMNS = ["sku", "name", "on_hand", "reorder_point", "on_order", "low", "preferred_supplier"];

/** "SKU X isn't in this company's catalog", with up to three look-alikes. */
async function skuNotFound(tx: Tx, sku: string): Promise<ReturnType<typeof toolError>> {
  const similar = await similarSkus(tx, sku);
  return toolError(
    `SKU ${sku} isn't in this company's catalog.` +
      (similar.length > 0 ? ` Did you mean ${similar.join(", ")}?` : " Use list_stock with a query to find the right SKU.") +
      " Nothing was changed.",
  );
}

export function registerStockTools(server: McpServer): void {
  server.registerTool(
    "list_stock",
    {
      title: "List stock",
      description:
        "Shows the STOCK TABLE screen: the company's products with stock on hand, reorder point, units on order and a " +
        "LOW badge, low items first, sortable and paged. Pick it to look through, find or count products: 'what's " +
        "running low?' (low_only: true), 'how many hammers do we have?' (query), 'show me the dairy products'. Not for " +
        "deciding what to buy (suggest_reorders shows the reorder form), an overview of the business " +
        "(get_inventory_dashboard), or one product's suppliers and history (get_product). When has_more is true, ask " +
        "for the next page.",
      inputSchema: z.object({
        query: plainLine(1, 60).optional().describe("Part of a SKU or product name, any case."),
        low_only: z.boolean().default(false).describe("Only products at or below their reorder point."),
        include_archived: z.boolean().default(false).describe("Also show archived products."),
        page: Page,
        page_size: PageSize,
      }),
      outputSchema: ListStockOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    async ({ query, low_only, include_archived, page, page_size }, ctx) =>
      withStorageErrors("list_stock", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const { rows, total } = await forTenant(tenant, "read", (tx) =>
          listStock(tx, { query, lowOnly: low_only, includeArchived: include_archived }, page, page_size),
        );
        const has_more = page * page_size < total;
        const what = [query ? `matching ${quoted(query)}` : null, low_only ? "at or below their reorder point" : null].filter(Boolean).join(", ");
        const text =
          rows.length === 0
            ? total > 0
              ? `No products on page ${page}: there are ${total}, so ask for an earlier page.`
              : `No products${what ? ` ${what}` : ""}.${low_only ? " Nothing is running low." : ""}`
            : `${total} product${total === 1 ? "" : "s"}${what ? ` ${what}` : ""}; page ${page}:\n${markdownTable(STOCK_COLUMNS, rows)}` +
              (has_more ? `\n\nMore on page ${page + 1}.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: { products: rows, page, has_more, total } };
      }),
  );

  server.registerTool(
    "get_product",
    {
      title: "Get a product",
      description:
        "Answers about ONE product by SKU, in text (no screen of its own): stock on hand, reorder point and quantity, " +
        "units on order, cost, which suppliers sell it at what price, and its last 10 stock movements. Pick it for 'why " +
        "did our rice stock drop?' or 'who sells LED bulbs and at what price?'. If the SKU isn't found it suggests " +
        "close matches. For many products use list_stock.",
      inputSchema: z.object({ sku: Sku.describe("The product's SKU, such as RICE-BAS-5KG.") }),
      outputSchema: Product,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sku }, ctx) =>
      withStorageErrors("get_product", "Try again in a moment.", async () =>
        forTenant(getTenant(ctx), "read", async (tx) => {
          const product = await getProduct(tx, sku);
          if (!product) return skuNotFound(tx, sku);
          const sellers = product.suppliers.map((s) => `${quoted(s.name)} at ${s.unit_price} (min ${s.min_order_qty})`).join("; ");
          const text =
            `${product.sku} ${quoted(product.name)}: ${product.on_hand} ${product.unit} on hand, reorder point ${product.reorder_point}, ` +
            `${product.on_order} on order${product.low ? " (LOW)" : ""}${product.active ? "" : " (archived)"}. ` +
            `Sold by: ${sellers || "no supplier yet"}. Last movements: ` +
            (product.recent_movements.map((m) => `${m.at.slice(0, 10)} ${m.qty_delta > 0 ? "+" : ""}${m.qty_delta} ${m.reason}`).join(", ") || "none") +
            ".";
          return { content: [{ type: "text" as const, text }], structuredContent: product };
        }),
      ),
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Records one change to a product's stock: a sale (negative), a return (positive), or a correction after a count or " +
        "for damage (adjustment or count, either sign). Deliveries are NOT recorded here: use receive_purchase_order. " +
        "Anyone in the company may record a movement, but an adjustment or count larger than the company's adjustment " +
        "threshold needs a manager. Pass a new idempotency_key for each movement; retrying with the same key records it once. " +
        "If stock falls to its reorder point, subscribers get a stock.low event.",
      inputSchema: z.object({
        sku: Sku.describe("The product's SKU."),
        qty_delta: z
          .number()
          .int()
          .min(-1_000_000)
          .max(1_000_000)
          .refine((n) => n !== 0, "qty_delta can't be 0.")
          .describe("Units added (positive) or removed (negative)."),
        reason: z.enum(["sale", "adjustment", "count", "return"]).describe("sale (negative), return (positive), adjustment or count (either sign)."),
        note: plainLine(2, 200).optional().describe("Why, in a few words, such as 'two cartons damaged in storage'."),
        idempotency_key: IdempotencyKey.describe("A new key for each movement, such as a UUID. Reuse it only to retry the same call."),
      }),
      outputSchema: MovementResult,
      // Adds a ledger row; with the same key twice it adds one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sku, qty_delta, reason, note, idempotency_key }, ctx) => {
      const limited = await checkWriteLimit("record_stock_movement", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (reason === "sale" && qty_delta > 0) return toolError("A sale takes stock out, so qty_delta must be negative. Nothing was recorded.");
      if (reason === "return" && qty_delta < 0) return toolError("A return puts stock back, so qty_delta must be positive. Nothing was recorded.");

      return withStorageErrors("record_stock_movement", "Nothing was recorded. Try again with the same idempotency_key.", async () => {
        if (reason === "adjustment" || reason === "count") {
          // A company without settings yet has no threshold: then every adjustment needs a manager (fail closed).
          const threshold = (await loadSettings(tenant))?.adjustment_threshold ?? 0;
          if (Math.abs(qty_delta) > threshold && !hasRole(tenant, "manager")) {
            return roleRequired("manager", tenant.role, `make an adjustment of more than ${threshold} units`);
          }
        }
        const key = `move:${idempotency_key}`;
        const outcome = await forTenant(tenant, "write", async (tx) => {
          const product = (await productsBySku(tx, [sku])).get(sku);
          if (!product) return { error: await skuNotFound(tx, sku) };
          if (!product.active) return { error: toolError(`${sku} is archived. Restore it with upsert_product before recording stock for it. Nothing was recorded.`) };

          const earlier = await movementByKey(tx, key);
          if (earlier && (earlier.productId !== product.productId || earlier.qtyDelta !== qty_delta || earlier.reason !== reason)) {
            return { error: toolError("That idempotency_key was already used for a different movement. Use a new key for a new movement. Nothing was recorded.") };
          }
          const before = await onHand(tx, product.productId);
          if (!earlier && before + qty_delta < 0) {
            return { error: toolError(`Only ${before} of ${sku} are on hand, so removing ${-qty_delta} would leave negative stock. Check the count. Nothing was recorded.`) };
          }
          if (!earlier) await insertMovement(tx, { productId: product.productId, qtyDelta: qty_delta, reason, key, note: note ?? null, userId: tenant.userId });
          const after = await onHand(tx, product.productId);
          const [levels] = await tx.queryForCompany(`select reorder_point from products where org_id = $1 and product_id = $2`, [product.productId]);
          const reorderPoint = Number(levels!.reorder_point);
          let eventId: string | null = null;
          if (!earlier && qty_delta < 0 && after <= reorderPoint) {
            const recorded = await recordEvent(tx, tenant.orgId, "stock.low", {
              sku,
              productName: product.name.slice(0, 120),
              onHand: after,
              reorderPoint,
              day: new Date().toISOString().slice(0, 10),
            });
            if (recorded.created) eventId = recorded.eventId;
          }
          return { result: { sku, name: product.name, qty_delta, reason, on_hand: after, reorder_point: reorderPoint, low: after <= reorderPoint, already_recorded: Boolean(earlier) }, eventId };
        });
        if ("error" in outcome) return outcome.error!;
        // After commit: push the event to webhook subscribers (never fails the call).
        if (outcome.eventId) await publishEvent(tenant, outcome.eventId);
        const r = outcome.result;
        const text =
          (r.already_recorded ? "Already recorded with this key, nothing new was added. " : `Recorded ${r.qty_delta > 0 ? "+" : ""}${r.qty_delta} ${sku} (${reason}). `) +
          `On hand now ${r.on_hand}, reorder point ${r.reorder_point}${r.low ? ": LOW, consider suggest_reorders." : "."}`;
        return { content: [{ type: "text" as const, text }], structuredContent: r };
      });
    },
  );

  server.registerTool(
    "upsert_product",
    {
      title: "Add or change a product (manager)",
      description:
        "Adds a product to the catalog, or changes the given fields of an existing one (the SKU is the key; fields left out " +
        "keep their values). A new product needs a name. Can also set the preferred supplier and that supplier's price. " +
        "Restores an archived product. Only a manager or the owner may use this. Opening stock is not set here: record it " +
        "with record_stock_movement (reason count).",
      inputSchema: z.object({
        sku: Sku.describe("The product's SKU: new to add a product, existing to change one."),
        name: plainLine(2, 120).optional(),
        unit: z.string().regex(/^[a-z]{1,12}$/, "A unit is a short lower-case word, such as each, bag, box or litre.").optional(),
        unit_cost: Money.optional().describe("What one unit costs the company, in its currency."),
        reorder_point: z.number().int().min(0).max(1_000_000).optional().describe("Reorder when stock falls to this many units."),
        reorder_qty: z.number().int().min(0).max(1_000_000).optional().describe("How many to order at a time."),
        preferred_supplier: SupplierName.optional().describe("The supplier's name, as in list_suppliers."),
        supplier_price: Money.optional().describe("The preferred supplier's price for one unit. Needs preferred_supplier."),
      }),
      outputSchema: Product,
      // Overwrites stored values (destructive), and the same call twice leaves the same product (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit("upsert_product", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "add or change products");
      if (input.supplier_price !== undefined && input.preferred_supplier === undefined) {
        return toolError("supplier_price needs preferred_supplier: say which supplier charges it. Nothing was changed.");
      }
      return withStorageErrors("upsert_product", "Nothing was changed. Try again in a moment.", async () =>
        forTenant(tenant, "write", async (tx) => {
          let supplierId: string | undefined;
          if (input.preferred_supplier !== undefined) {
            const supplier = await supplierByName(tx, input.preferred_supplier);
            if (!supplier) return toolError(`There is no supplier called ${quoted(input.preferred_supplier)}. Add it with upsert_supplier first. Nothing was changed.`);
            supplierId = supplier.supplierId;
          }
          const existing = (await productsBySku(tx, [input.sku])).get(input.sku);
          if (!existing && !input.name) return toolError(`${input.sku} is a new product, so it needs a name. Nothing was changed.`);
          const { created } = await upsertProduct(tx, input.sku, {
            name: input.name,
            unit: input.unit,
            unit_cost: input.unit_cost,
            reorder_point: input.reorder_point,
            reorder_qty: input.reorder_qty,
            preferredSupplierId: supplierId,
          });
          if (supplierId && input.supplier_price !== undefined) {
            const product = (await productsBySku(tx, [input.sku])).get(input.sku)!;
            await setSupplierPrice(tx, supplierId, product.productId, input.supplier_price);
          }
          const product = (await getProduct(tx, input.sku))!;
          return {
            content: [{ type: "text" as const, text: `${created ? "Added" : "Updated"} ${product.sku} ${quoted(product.name)}.` }],
            structuredContent: product,
          };
        }),
      );
    },
  );

  server.registerTool(
    "archive_product",
    {
      title: "Archive a product (manager)",
      description:
        "Archives a product: it leaves list_stock and reorder suggestions, and can't be ordered or moved, but its history " +
        "stays. Nothing is deleted, and upsert_product with the same SKU restores it. Only a manager or the owner may use " +
        "this, and it first asks the user to confirm by typing ARCHIVE (a form, or a second call with confirmation_token).",
      inputSchema: z.object({ sku: Sku.describe("The product's SKU."), ...ConfirmationFields }),
      outputSchema: z.object({ sku: z.string(), archived: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit("archive_product", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "archive products");
      return withStorageErrors("archive_product", "Nothing was changed. Try again in a moment.", async () => {
        // Check the SKU before asking, so the user never confirms something that can't happen.
        const found = await forTenant(tenant, "read", async (tx) => {
          const product = (await productsBySku(tx, [input.sku])).get(input.sku);
          return product ? { product } : { error: await skuNotFound(tx, input.sku) };
        });
        if ("error" in found) return found.error!;
        if (!found.product.active) {
          return { content: [{ type: "text" as const, text: `${input.sku} is already archived.` }], structuredContent: { sku: input.sku, archived: true } };
        }
        const gate = await confirmBeforeActing(ctx, {
          tool: "archive_product",
          args: input,
          summary: `This will archive ${input.sku} ${quoted(found.product.name)}: it can no longer be ordered or moved until restored.`,
          word: "ARCHIVE",
        });
        if (gate) return gate;
        await forTenant(tenant, "write", (tx) => archiveProduct(tx, input.sku));
        return { content: [{ type: "text" as const, text: `Archived ${input.sku}.` }], structuredContent: { sku: input.sku, archived: true } };
      });
    },
  );
}
