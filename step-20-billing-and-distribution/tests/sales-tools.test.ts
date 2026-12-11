import { beforeAll, describe, expect, it } from "vitest";
import { callTool, rpc } from "./mcp";
import { type Connection, connect } from "./oauth";

// The shape of the tool surface, which needs no database: which tools exist,
// which of them write, and that none of them can be handed SQL or an ID.

type Tool = {
  name: string;
  description: string;
  inputSchema: { properties?: Record<string, { enum?: string[] }> };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

let user: Connection;
let tools: Tool[];

beforeAll(async () => {
  user = await connect();
  const { result } = await rpc<{ tools: Tool[] }>(user.accessToken, "tools/list", {});
  tools = result?.tools ?? [];
});

describe("the sales tools", () => {
  it("replace the notes tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "change_plan",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_sales_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
      "whoami",
    ]);
  });

  it("are all read-only, except create_order, the draft writers and the admin-only company tools", () => {
    // The writers' annotations are checked in their own tests (here for
    // create_order, in tests/tenancy/company-tools.test.ts for the company tools, in
    // tests/add-policy-document.test.ts for add_policy_document).
    const writers = [
      "create_order",
      "add_to_draft",
      "clear_draft",
      "submit_draft",
      "update_company_settings",
      "update_company_playbook",
      "invite_member",
      "remove_member",
      "add_policy_document",
      "bulk_import_orders",
      "start_sales_report",
      "generate_sales_report",
      "approve_report",
      "change_plan",
    ];
    for (const tool of tools.filter((t) => !writers.includes(t.name))) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
  });

  it("mark create_order as a write that adds, and isn't safe to repeat", () => {
    const createOrder = tools.find((t) => t.name === "create_order");
    expect(createOrder?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("mark the draft tools for what they do (step 11)", () => {
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    // Sets quantities, so the same call twice leaves the same draft.
    expect(annotations("add_to_draft")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(annotations("view_draft")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // Throws the draft away for good; clearing twice changes nothing more.
    expect(annotations("clear_draft")).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    // Each successful call saves a new order.
    expect(annotations("submit_draft")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it("mark the import tools for what they do (step 12)", () => {
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    // Each call starts a new import that adds orders; it never changes or removes any.
    expect(annotations("bulk_import_orders")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(annotations("get_import_status")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("mark the sales report tools for what they do (step 13)", () => {
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    // Each finished report is a new one, so starting is not idempotent; it only adds.
    expect(annotations("start_sales_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(annotations("generate_sales_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(annotations("get_report_status")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // Publishes the report; approving twice publishes once.
    expect(annotations("approve_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("take no SQL, table, company or user from the model", () => {
    for (const tool of tools) {
      const inputs = Object.keys(tool.inputSchema.properties ?? {});
      for (const input of inputs) expect(input, tool.name).not.toMatch(/sql|query|table|org|company|user/i);
    }
  });

  it("offer exactly ten named business questions", () => {
    const question = tools.find((t) => t.name === "answer_business_question")?.inputSchema.properties?.question;
    expect(question?.enum).toHaveLength(10);
    expect(question?.enum).toEqual(expect.arrayContaining(["monthly_revenue", "top_products"]));
  });

  it("refuse a question that isn't on the list", async () => {
    const { result, error } = await rpc<{ isError?: boolean }>(user.accessToken, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "drop table orders" },
    });
    // Either a protocol error or a tool error; never an answer.
    expect(Boolean(error) || result?.isError === true).toBe(true);
  });

  it("explain a period that ends before it starts", async () => {
    const result = await callTool(user.accessToken, "answer_business_question", {
      question: "monthly_revenue",
      start_date: "2026-03-01",
      end_date: "2026-01-01",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("is after end_date");
  });
});
