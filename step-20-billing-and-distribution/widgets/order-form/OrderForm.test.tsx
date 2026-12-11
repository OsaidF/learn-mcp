import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreatedOrder, OrderFormOutput } from "../../src/schemas/order-form";
import { failed, hostApp, ok, sendResult } from "../test/fake-host";
import { OrderForm } from "./OrderForm";

vi.mock("@modelcontextprotocol/ext-apps/react", async () => (await import("../test/fake-host")).extApps);

afterEach(cleanup);

const form = (prefill: OrderFormOutput["prefill"] = {}, overrides: Partial<OrderFormOutput> = {}): OrderFormOutput => ({
  customers: [
    { name: "Harbor Lane Café", email: "buyer@harborlane.test" },
    { name: "Northwind Deli", email: "orders@northwind.test" },
  ],
  products: [
    { name: "Espresso Beans 1kg", catalog_price: 25 },
    { name: "Paper Filters", catalog_price: 4.5 },
  ],
  more_customers: false,
  more_products: false,
  prefill,
  ...overrides,
});

const created: CreatedOrder = {
  order_number: "SO-2001",
  order_date: "2026-03-01",
  customer: "Harbor Lane Café",
  lines: [{ product: "Espresso Beans 1kg", quantity: 2, unit_price: 25, line_total: 50 }],
  total: 50,
  note: null,
};

const createButton = () => screen.getByRole("button", { name: "Create order" }) as HTMLButtonElement;

describe("order form widget", () => {
  it("fills in what the model already knew, matched to the real catalogue", () => {
    render(<OrderForm />);
    sendResult(ok(form({ customer: "harbor lane café", items: [{ product: "espresso beans 1kg", quantity: 2 }] })));
    expect((screen.getByRole("combobox", { name: /customer/i }) as HTMLSelectElement).value).toBe("buyer@harborlane.test");
    expect((screen.getByLabelText("Product, line 1") as HTMLSelectElement).value).toBe("Espresso Beans 1kg");
    expect((screen.getByLabelText("Quantity, line 1") as HTMLInputElement).value).toBe("2");
    expect(createButton().disabled).toBe(false);
  });

  it("lists what it couldn't match instead of guessing", () => {
    render(<OrderForm />);
    sendResult(ok(form({ customer: "Nobody Ltd", items: [{ product: "Oat Milk", quantity: 1 }] })));
    expect(document.body.textContent).toContain("Not in the catalogue");
    expect(document.body.textContent).toContain("Oat Milk");
  });

  it("won't send until a customer and every product are chosen", () => {
    render(<OrderForm />);
    sendResult(ok(form()));
    expect(createButton().disabled).toBe(true);
    expect(document.body.textContent).toContain("Choose a customer.");
  });

  it("creates the order with create_order (email, items, date), then shows the receipt and tells the chat", async () => {
    render(<OrderForm />);
    sendResult(ok(form({ customer: "Harbor Lane Café", items: [{ product: "Espresso Beans 1kg", quantity: 2 }], order_date: "2026-03-01" })));
    hostApp().callServerTool.mockResolvedValue(ok(created));

    fireEvent.click(createButton());

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("SO-2001 saved"));
    expect(hostApp().callServerTool).toHaveBeenCalledTimes(1);
    expect(hostApp().callServerTool).toHaveBeenCalledWith({
      name: "create_order",
      arguments: { customer: "buyer@harborlane.test", items: [{ product: "Espresso Beans 1kg", quantity: 2 }], order_date: "2026-03-01" },
    });
    // The message sent as the user carries only checked values, never stored names (step 16).
    const message = JSON.stringify(hostApp().sendMessage.mock.calls[0]?.[0]);
    expect(message).toContain("SO-2001");
    expect(message).not.toContain("Harbor Lane");
  });

  it("keeps the form editable and shows the server's reason when create_order refuses", async () => {
    render(<OrderForm />);
    sendResult(ok(form({ customer: "Harbor Lane Café", items: [{ product: "Paper Filters", quantity: 3 }] })));
    hostApp().callServerTool.mockResolvedValue(failed("Unknown product. Nothing was saved."));

    fireEvent.click(createButton());

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Nothing was saved"));
    expect(createButton().disabled).toBe(false);
  });

  it("locks the form when it can't tell whether the order was saved, so it isn't entered twice", async () => {
    render(<OrderForm />);
    sendResult(ok(form({ customer: "Harbor Lane Café", items: [{ product: "Paper Filters", quantity: 3 }] })));
    hostApp().callServerTool.mockRejectedValue(new Error("connection lost"));

    fireEvent.click(createButton());

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/didn't confirm/));
    expect(createButton().disabled).toBe(true);
    fireEvent.click(createButton());
    expect(hostApp().callServerTool).toHaveBeenCalledTimes(1);
  });

  it("explains an empty company instead of showing a form nobody can fill", () => {
    render(<OrderForm />);
    sendResult(ok(form({}, { products: [] })));
    expect(document.body.textContent).toContain("no products yet");
  });
});
