import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TOOL_SCOPES } from "../../src/auth/scopes";
import { hasDatabase } from "../db";
import { callTool, rpc, type ToolResult } from "../mcp";
import { type Connection, connect, connectTo } from "../oauth";

// THE TOOL CONTRACT (step 17): what every client and model relies on, checked
// over MCP for all tools at once, so a new tool is covered the day it is added.
//
// - tools/list matches a reviewed snapshot (tools-list.snapshot.json). Any
//   change to a name, description, schema, annotation or widget link fails
//   this test until the snapshot is updated on purpose (npx vitest run
//   --project integration -u). A reworded description passes every other
//   test, yet can make the model stop choosing the tool, so when this fails,
//   run the eval set (npm run evals) before shipping.
// - The annotations say what each tool really does.
// - A bad argument is an error the model can read and fix, never a crash.
// - What a tool returns matches the outputSchema it advertises.
// - No prompts: reusable procedures are skills (step 10), prompts stayed in step 3.
// - A member can't use an admin tool, even with a token that has every scope.

type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
};
type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  minimum?: number;
  minLength?: number;
  items?: JsonSchema;
  [key: string]: unknown;
};

/** The tools that change something, so readOnlyHint must be false. Everything else must be read-only. */
const WRITES = new Set([
  "create_order",
  "add_to_draft",
  "clear_draft",
  "submit_draft",
  "start_sales_report",
  "generate_sales_report",
  "approve_report",
  "bulk_import_orders",
  "add_policy_document",
  "update_company_settings",
  "update_company_playbook",
  "invite_member",
  "remove_member",
  "change_plan",
]);
/** The writes that can overwrite or delete what is already there, so the host asks the user first. */
const DESTRUCTIVE = new Set(["clear_draft", "add_policy_document", "update_company_settings", "update_company_playbook", "remove_member"]);
/** Tools that reach a service outside this server (Stripe), so openWorldHint is true. */
const OPEN_WORLD = new Set(["change_plan"]);
/** Tools that answer with a task (Tasks extension, step 14) and so have no outputSchema of their own. */
const TASK_TOOLS = new Set(["generate_sales_report"]);

/** company:admin tools, from the scope table: the server's own source of truth. */
const ADMIN_TOOLS = Object.entries(TOOL_SCOPES)
  .filter(([, scope]) => scope === "company:admin")
  .map(([name]) => name);

/** Arguments that pass validation for each admin tool, so a refusal is the ROLE check, not a schema error. */
const ADMIN_ARGS: Record<string, (admin: Connection) => Record<string, unknown>> = {
  list_company_members: () => ({}),
  invite_member: () => ({ email: "newcomer@contract.test", role: "member" }),
  remove_member: (admin) => ({ email: admin.email }),
  update_company_settings: () => ({ fiscal_year_start_month: 4 }),
  update_company_playbook: () => ({ monthly_revenue_target: 1000 }),
  add_policy_document: () => ({ document_id: "returns", text: "Returns\n\nDamaged goods may be returned within 14 days." }),
  bulk_import_orders: () => ({ csv: "order_number,order_date,customer,product,quantity\nC-1,2026-01-05,buyer@contract.test,Widget,1" }),
  approve_report: () => ({ report_id: crypto.randomUUID() }),
  change_plan: () => ({ plan: "pro" }),
};

let admin: Connection;
let tools: ListedTool[];

beforeAll(async () => {
  admin = await connect();
  const { result } = await rpc<{ tools: ListedTool[] }>(admin.accessToken, "tools/list", {});
  tools = result?.tools ?? [];
});

const textOf = (result: ToolResult) => result.content.map((block) => block.text).join("\n");

describe("tools/list", () => {
  it("lists exactly the tools in the scope table, each once", () => {
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("matches the reviewed snapshot (names, descriptions, schemas, annotations, widgets)", async () => {
    // Sorted by name, so registering tools in another order isn't a change.
    const contract = [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, title, description, inputSchema, outputSchema, annotations, _meta }) => ({
        name,
        title,
        description,
        inputSchema,
        outputSchema,
        annotations,
        widget: _meta?.ui?.resourceUri ?? null,
      }));
    await expect(JSON.stringify(contract, null, 2) + "\n").toMatchFileSnapshot("./tools-list.snapshot.json");
  });

  it("gives every tool a title, a description the model can act on, and object schemas", () => {
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      // Long enough to say what it does AND when to use it.
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThanOrEqual(80);
      expect(tool.inputSchema.type, tool.name).toBe("object");
      if (TASK_TOOLS.has(tool.name)) continue;
      expect(tool.outputSchema?.type, `${tool.name} has no outputSchema`).toBe("object");
    }
  });

  it("annotates every tool by what it really does", () => {
    for (const tool of tools) {
      const a = tool.annotations ?? {};
      // All four hints are set explicitly: a missing hint means the host guesses.
      expect(Object.keys(a).sort(), tool.name).toEqual(["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"]);
      expect(a.readOnlyHint, tool.name).toBe(!WRITES.has(tool.name));
      expect(a.destructiveHint, tool.name).toBe(DESTRUCTIVE.has(tool.name));
      // Closed world: every tool touches only this server's own storage,
      // except change_plan (step 20), which creates a session at Stripe.
      expect(a.openWorldHint, tool.name).toBe(OPEN_WORLD.has(tool.name));
      // Reading twice is always the same as reading once.
      if (a.readOnlyHint) expect(a.idempotentHint, tool.name).toBe(true);
    }
  });
});

describe("prompts", () => {
  it("offers none: prompts/list is not a method on this server", async () => {
    const { result, error } = await rpc(admin.accessToken, "prompts/list", {});
    expect(result).toBeUndefined();
    expect(error).toMatchObject({ code: -32601 });
  });
});

/**
 * A value no argument here accepts: an object, unless the argument is itself
 * an object, then a number. (A plain number or string could happen to be
 * valid for an argument that accepts several types.)
 */
function wrongValue(schema: JsonSchema): unknown {
  return ([] as string[]).concat(schema.type ?? []).includes("object") ? 12345 : { not: "valid" };
}

describe("a bad argument is an error the model can read and fix, never a crash", () => {
  it.each(Object.keys(TOOL_SCOPES))("%s", async (name) => {
    const tool = tools.find((t) => t.name === name)!;
    const properties = Object.entries(tool.inputSchema.properties ?? {});
    // Tools that take no arguments can't be given a bad one.
    if (properties.length === 0) return;

    // A missing required argument if there is one, else the first argument with the wrong type.
    const required = tool.inputSchema.required ?? [];
    const [field, args] =
      required.length > 0
        ? [required[0], {}]
        : [properties[0][0], { [properties[0][0]]: wrongValue(properties[0][1]) }];

    const result = await callTool(admin.accessToken, name, args);
    expect(result.isError, `${name} accepted ${JSON.stringify(args)}`).toBe(true);
    // The message names the argument, so the model knows what to fix.
    expect(textOf(result)).toContain(field);
    expect(result.structuredContent).toBeUndefined();
  });
});

/** The smallest valid arguments for a read-only tool, from its own input schema. */
function minimalArgs(schema: JsonSchema): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const field of schema.required ?? []) {
    const property = schema.properties?.[field] ?? {};
    const types = ([] as string[]).concat(property.type ?? []);
    if (property.enum) args[field] = property.enum[0];
    // A list of choices (show_sales_dashboard's panels): the first choice alone.
    else if (types.includes("array") && property.items?.enum) args[field] = [property.items.enum[0]];
    else if (types.includes("integer") || types.includes("number")) args[field] = property.minimum ?? 1;
    else args[field] = "What is our returns policy for damaged goods?";
  }
  return args;
}

// Needs Neon: most read-only tools query the company's tables.
describe.skipIf(!hasDatabase)("what a read-only tool returns matches its outputSchema", () => {
  // generate_sales_report and the writes are exercised in their own suites; here only
  // tools that can be called safely on an empty company with the smallest arguments.
  const READS = Object.keys(TOOL_SCOPES).filter((name) => !WRITES.has(name));
  // On a brand-new company these answer "nothing here yet" and tell the model
  // what to do instead, rather than an empty result. Their full results are
  // checked with real data in their own suites (company-tools, policy-search,
  // order-import, sales-report).
  const NOTHING_YET = ["get_import_status", "get_report_status", "get_company_settings", "search_sales_policy", "find_products"];

  it.each(READS)("%s", async (name) => {
    const tool = tools.find((t) => t.name === name)!;
    const result = await callTool(admin.accessToken, name, minimalArgs(tool.inputSchema));
    if (result.isError) {
      expect(NOTHING_YET, `${name}: ${textOf(result)}`).toContain(name);
      // Not a crash or a database error: a sentence that says what to do next.
      expect(textOf(result)).not.toMatch(/didn't respond|internal error/i);
      return;
    }
    // The advertised JSON Schema, turned back into a validator, must accept the real result.
    const validator = z.fromJSONSchema(tool.outputSchema as Parameters<typeof z.fromJSONSchema>[0]);
    const parsed = validator.safeParse(result.structuredContent);
    expect(parsed.success, `${name}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues).slice(0, 500)}`).toBe(true);
    // And the text summary is there for clients that ignore structuredContent.
    expect(textOf(result).length, name).toBeGreaterThan(0);
  });
});

describe("a member can't use an admin tool, even with every scope", () => {
  let member: Connection;

  beforeAll(async () => {
    const newcomer = await connect();
    await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), admin.orgId, newcomer.userId, Date.now())
      .run();
    // A token for the ADMIN's company, where the newcomer is only a member.
    member = await connectTo(newcomer, admin.orgId);
  });

  it("has arguments for every admin tool (add one here when you add an admin tool)", () => {
    expect(Object.keys(ADMIN_ARGS).sort()).toEqual([...ADMIN_TOOLS].sort());
  });

  it.each(ADMIN_TOOLS)("%s is refused for the member's role", async (name) => {
    const result = await callTool(member.accessToken, name, ADMIN_ARGS[name](admin));
    const text = textOf(result);
    expect(result.isError, `${name} ran for a member: ${text}`).toBe(true);
    // Refused for the role, not for a schema mistake in this test.
    expect(text).not.toMatch(/Input validation error/);
    expect(text).toMatch(/admin/i);
  });

  it("left the company as it was: the admin is still there and nobody was invited", async () => {
    const admins = await env.AUTH_DB.prepare("select count(*) as n from member where organizationId = ? and role in ('admin', 'owner')")
      .bind(admin.orgId)
      .first<{ n: number }>();
    expect(admins?.n).toBe(1);
    const invited = await env.AUTH_DB.prepare("select count(*) as n from invitation where organizationId = ?").bind(admin.orgId).first<{ n: number }>();
    expect(invited?.n).toBe(0);
  });
});
