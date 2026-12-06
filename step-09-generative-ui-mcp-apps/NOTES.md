# Step 09 notes

**Live MCP URL:** https://learn-mcp-step-09.osaid-mcpserver.workers.dev/mcp

The step 8 server, with three React widgets (MCP Apps) that render inside the chat in Claude and ChatGPT. Each widget is built into one self-contained HTML file (`npm run build:widgets`) and served as a `ui://` resource with the type `text/html;profile=mcp-app`. A tool points to its widget with `_meta.ui.resourceUri`, and the host shows the widget with the tool's result. Only the standard `@modelcontextprotocol/ext-apps` API is used, with nothing Claude-only or ChatGPT-only. Every tool still returns a text answer too, so apps without widgets work as before.

## Widgets

### Orders table (`ui://stockroom/orders-table.html`)

- **Shown by:** `list_orders`, when the user wants to see specific orders ("show me last week's orders", "what did Harbor Lane Café order in March?").
- **What it shows:** how many orders match, the filters and the total of the orders shown, then one row per order: number, date, customer, items, units and total. The columns sort, and long item lists are cut to two lines with the full text on hover.
- **Calls back through the host:**
  - **Load more** calls `list_orders` again (`app.callServerTool`) with the same filters and the next-page cursor.
  - **Ask** on a row puts a question about that order into the chat (`app.sendMessage`).
  - After loading more, the widget quietly tells the model which orders are on screen (`app.updateModelContext`).
- **Errors and edge cases:** a tool error, an unexpected result or no matching orders each show a clear message. A narrow window hides the Items and Units columns.

### Sales chart (`ui://stockroom/sales-chart.html`)

- **Shown by:** `get_sales_summary`, when the user asks how much, a trend, or who or what sold best ("sales by month this year", "best sellers last quarter", "biggest customers").
- **What it shows:** the period's total revenue, orders and units, then either columns over time (by month) or ranked bars, highest first (by product or by customer). The remainder ("9 other products") shows as a value with no bar, so it doesn't squash the real bars.
- **Calls back through the host:** the **Month / Product / Customer** switch calls `get_sales_summary` again for the same period, then tells the model which view is showing (`app.updateModelContext`).
- **Design:** one colour, blue, checked for contrast against light and dark chat backgrounds. Every bar has a hover and keyboard tooltip, and **Show as table** gives the same numbers as a table.

### Order form (`ui://stockroom/order-form.html`)

- **Shown by:** `open_order_form`, a new read-only tool, whenever the user wants to enter an order ("new order for Harbor Lane Café: 4 Espresso Beans 1kg"). It loads the company's customers and products (up to 200 of each) and saves nothing.
- **What it shows:** a customer picker, product lines with quantities, a live total at today's prices, and the order date. Anything the model already knew is filled in (prefill), and names not in the catalogue are flagged.
- **Calls back through the host:** **Create order** calls `create_order` itself (`app.callServerTool`). The server checks the user's company, customer, products and date exactly as when the model calls it. On success, the form shows a receipt and posts "I created order SO-… It's saved; don't create it again" in the chat (`app.sendMessage`).
- **Safety:** one press saves at most one order. The form sends the customer's email, because two customers can share a name. If the call fails without an answer, the form says it can't confirm whether the order was saved, instead of offering a retry that could create a duplicate.
- **Lesson learned:** a normal form submit is silently blocked when the host's iframe sandbox doesn't allow forms, so Create order is a plain button that calls the tool directly.

## Tenant isolation

- The widget HTML is the same static file for every company and holds no data. Company data reaches a widget only through tool results.
- Every call a widget makes goes through the host with the user's own token, so the server re-checks the company on each one.
- The cross-tenant tests run `open_order_form` as an attacker, including a prefill naming the victim's customer and product, and nothing leaks.
