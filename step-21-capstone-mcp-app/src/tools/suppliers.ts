import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getSupplier, listSuppliers, similarSuppliers, upsertSupplier } from "../db/inventory";
import { forTenant } from "../db/tenant";
import { MULTI_LINE, MULTI_LINE_MESSAGE, plainLine } from "../schemas/plain-text";
import { ListSuppliersOutput, Page, PageSize, Supplier, SupplierName } from "../schemas/inventory";
import { getTenant, hasRole } from "../tenant/context";
import { roleRequired, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { markdownTable } from "./table";
import { quoted } from "./text";

// Suppliers: who the company buys from, their lead times and written terms,
// and what each sells at what price. Supplier text (names, terms, notes) is
// typed by the company's people, so every result marks it as untrusted data.

const COLUMNS = ["name", "lead_time_days", "payment_terms", "products", "open_orders", "email"];

export function registerSupplierTools(server: McpServer): void {
  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "Lists the company's suppliers with lead time, payment terms, how many products each sells and how many purchase " +
        "orders are open with them. Use it to browse or find a supplier by part of its name. For one supplier's written " +
        "terms (returns, minimums, delivery days) and price list, use get_supplier. Paged.",
      inputSchema: z.object({
        query: plainLine(1, 60).optional().describe("Part of the supplier's name, any case."),
        page: Page,
        page_size: PageSize,
      }),
      outputSchema: ListSuppliersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, page, page_size }, ctx) =>
      withStorageErrors("list_suppliers", "Try again in a moment.", async () => {
        const { rows, total } = await forTenant(getTenant(ctx), "read", (tx) => listSuppliers(tx, query, page, page_size));
        const has_more = page * page_size < total;
        const text =
          rows.length === 0
            ? query
              ? `No supplier's name contains ${quoted(query)}.`
              : "This company has no suppliers yet. A manager can add one with upsert_supplier."
            : `${total} supplier${total === 1 ? "" : "s"}; page ${page}:\n${markdownTable(COLUMNS, rows)}` + (has_more ? `\n\nMore on page ${page + 1}.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: { suppliers: rows, page, has_more, total } };
      }),
  );

  server.registerTool(
    "get_supplier",
    {
      title: "Get a supplier",
      description:
        "Shows one supplier by name: contact details, lead time, payment terms, their written terms (returns, minimum " +
        "order, delivery days) and their price list for this company's products. Use it for questions such as 'what are " +
        "Atlas's return terms?' or 'how long does Indus Dairy take to deliver?'. Answer from terms_text only, and say so " +
        "when it doesn't cover the question; don't guess a supplier's terms.",
      inputSchema: z.object({ name: SupplierName.describe("The supplier's name, any case, as in list_suppliers.") }),
      outputSchema: Supplier,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }, ctx) =>
      withStorageErrors("get_supplier", "Try again in a moment.", async () =>
        forTenant(getTenant(ctx), "read", async (tx) => {
          const supplier = await getSupplier(tx, name);
          if (!supplier) {
            const similar = await similarSuppliers(tx, name);
            return toolError(
              `There is no supplier called ${quoted(name)}.` +
                (similar.length > 0 ? ` Did you mean ${similar.map((s) => quoted(s)).join(", ")}?` : " Use list_suppliers to see them all."),
            );
          }
          const text =
            `${quoted(supplier.name)}: lead time ${supplier.lead_time_days} days, terms ${quoted(supplier.payment_terms ?? "not set")}, ` +
            `${supplier.products} products, ${supplier.open_orders} open orders.\n` +
            `Written terms: ${supplier.terms_text ? quoted(supplier.terms_text) : "none stored (don't assume any)."}`;
          return { content: [{ type: "text" as const, text }], structuredContent: supplier };
        }),
      ),
  );

  server.registerTool(
    "upsert_supplier",
    {
      title: "Add or change a supplier (manager)",
      description:
        "Adds a supplier, or changes the given fields of an existing one (the name is the key, any case; fields left out " +
        "keep their values). Restores an archived supplier. Only a manager or the owner may use this. To set what a " +
        "supplier charges for a product, use upsert_product with preferred_supplier and supplier_price.",
      inputSchema: z.object({
        name: SupplierName.describe("The supplier's name."),
        email: z.email().max(200).optional(),
        phone: z.string().regex(/^[0-9+() -]{5,40}$/, "Digits, spaces, +, - and brackets only.").optional(),
        lead_time_days: z.number().int().min(0).max(365).optional().describe("Days from order to delivery."),
        payment_terms: plainLine(2, 60).optional().describe("Such as Net 30."),
        terms_text: z
          .string()
          .trim()
          .min(10)
          .max(2000)
          .regex(MULTI_LINE, MULTI_LINE_MESSAGE)
          .optional()
          .describe("The supplier's written terms: returns, minimum order, delivery days. Replaces the stored text."),
        notes: plainLine(2, 500).optional(),
      }),
      outputSchema: Supplier,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, ...change }, ctx) => {
      const limited = await checkWriteLimit("upsert_supplier", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "manager")) return roleRequired("manager", tenant.role, "add or change suppliers");
      return withStorageErrors("upsert_supplier", "Nothing was changed. Try again in a moment.", async () =>
        forTenant(tenant, "write", async (tx) => {
          const saved = await upsertSupplier(tx, name, change);
          const supplier = (await getSupplier(tx, saved.name))!;
          return {
            content: [{ type: "text" as const, text: `${saved.created ? "Added" : "Updated"} supplier ${quoted(supplier.name)}.` }],
            structuredContent: supplier,
          };
        }),
      );
    },
  );
}
