import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { plainLine } from "../schemas/plain-text";
import { listCustomers, listProducts } from "../db/catalog";
import { forTenant } from "../db/tenant";
import { FORM_LIST_LIMIT, OrderFormOutput, OrderLine } from "../schemas/order-form";
import { getTenant } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { withStorageErrors } from "./errors";

// open_order_form: shows the order-entry form in the chat.
//
// It only reads (the company's customers and products, for the pick-lists).
// The order is saved later, when the user presses "Create order" in the
// widget: the widget then calls create_order itself, through the host
// (app.callServerTool). That call is an ordinary tools/call with the user's
// token, so create_order checks the company, the customer, the products and
// the date exactly as when the model calls it.
//
// The model can pass what it already knows from the chat (prefill). That is
// only a starting point the user sees and can change; nothing is saved here.

export function registerOpenOrderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Opens an order form in the chat: the user picks the customer and products, sets quantities, sees the total " +
        "at today's prices, and saves the order with a Create order button. Pick this whenever the user wants to " +
        "enter, place, record or start a new order ('new order for Harbor Lane Café', 'I need to put in an order', " +
        "'order 4 espresso beans for Northwind'), even when they gave every detail: the form is how they check and " +
        "confirm it. Fill prefill with what they already said (customer, products and quantities, date) and leave " +
        "the rest out. If the user is building an order bit by bit over several messages, or asks to start or keep " +
        "a draft, use add_to_draft instead. This tool saves nothing. The form saves the order itself and then posts the order number in " +
        "the chat; that order already exists, so never call create_order for it. If the user says they can't see a " +
        "form, ask them for the details and call create_order instead.",
      inputSchema: z.object({
        prefill: z
          .object({
            customer: plainLine(1, 200).optional().describe("The customer's name or email, as the user said it."),
            items: z.array(OrderLine).max(50).optional().describe("Products and quantities the user already named."),
            order_date: z.iso.date().optional().describe("The day of the sale, YYYY-MM-DD, if the user gave one."),
          })
          .optional()
          .describe("What the user already told you about the order. Optional: leave out to open an empty form."),
      }),
      outputSchema: OrderFormOutput,
      // Read-only: it lists customers and products and saves nothing.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
    },
    async ({ prefill }, ctx) =>
      withStorageErrors("open_order_form", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        const [customers, products] = await forTenant(tenant, "read", (tx) =>
          Promise.all([listCustomers(tx, FORM_LIST_LIMIT), listProducts(tx, FORM_LIST_LIMIT)]),
        );

        const text =
          `Order form opened with ${customers.rows.length} customer${customers.rows.length === 1 ? "" : "s"} and ` +
          `${products.rows.length} product${products.rows.length === 1 ? "" : "s"}. ` +
          (customers.rows.length === 0 || products.rows.length === 0
            ? "The company needs at least one customer and one product before it can take an order."
            : "The form is in front of the user now: they check it and press Create order, and the form then posts the order " +
              "number in the chat. Don't save the order yourself. Only if the user says they can't see a form, ask them " +
              "for the customer, products and quantities and call create_order. " +
              `Products and today's prices: ${products.rows.map((p) => `${p.name} (${p.catalog_price})`).join(", ")}.`);

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            customers: customers.rows,
            products: products.rows,
            more_customers: customers.more,
            more_products: products.more,
            prefill: prefill ?? {},
          },
        };
      }),
  );
}
