import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_EVENT } from "../src/reports/params";
import type { ReportState } from "../src/schemas/sales-report";
import { reportAsTask } from "../src/tools/sales-report-task";
import { asOwner, hasDatabase, ownerRows } from "./db";
import { callTool, rpc2026, type ToolResult } from "./mcp";
import { type Connection, connect, connectTo } from "./oauth";

// generate_sales_report as an MCP task (step 14): a client that declares the
// Tasks extension gets a task handle and follows it with tasks/get; any other
// client gets start_sales_report's ordinary answer. The task ID is the
// report_id and the Workflow instance ID, so get_report_status (the fallback)
// sees the same report. A report longer than a year waits in input_required
// for the user's answer (tasks/update); tasks/cancel terminates the run.

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
/** A client that supports tasks AND can show forms, so it is asked through the task. */
const TASKS_AND_FORMS = { ...TASKS, elicitation: { form: {} } };
const YEAR = 2025;
const ORDERS = 20;
/** 18 months, holding all ORDERS orders (they are in early 2025). Starts in 2024, so it never clashes with a 2025 report. */
const LONG = { from_month: "2024-07", to_month: "2025-12" };
const orgs: string[] = [];

type TaskAnswer = {
  resultType?: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  result?: ToolResult;
  error?: { code: number; message: string };
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: Record<string, unknown> } }>;
};

/** A fresh company (its creator is its admin) with one customer, one product and ORDERS orders early in YEAR. */
async function company(): Promise<Connection> {
  const who = await connect();
  orgs.push(who.orgId);
  await asOwner([
    { text: "insert into categories (org_id, name) values ($1, 'Parts')", params: [who.orgId] },
    { text: "insert into customers (org_id, name, email, city) values ($1, 'Alder Foods', 'buyer@alder.test', 'Lahore')", params: [who.orgId] },
    {
      text: `insert into products (org_id, category_id, name, catalog_price)
             select $1, category_id, 'Widget', 10.00 from categories where org_id = $1`,
      params: [who.orgId],
    },
    {
      text: `insert into orders (org_id, order_number, customer_id, order_date)
             select $1, 'TK-' || g, (select customer_id from customers where org_id = $1), date '${YEAR}-01-01' + g * 7
               from generate_series(1, ${ORDERS}) as g`,
      params: [who.orgId],
    },
    {
      text: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select o.org_id, o.order_id, p.product_id, 3, 10.00
               from orders o join products p on p.org_id = o.org_id where o.org_id = $1`,
      params: [who.orgId],
    },
  ]);
  return who;
}

const getTask = (who: Connection, taskId: string) => rpc2026<TaskAnswer>(who.accessToken, "tasks/get", { taskId }, TASKS);
const cancelTask = (who: Connection, taskId: string) => rpc2026<Record<string, unknown>>(who.accessToken, "tasks/cancel", { taskId }, TASKS);
const answer = (who: Connection, taskId: string, response: unknown) =>
  rpc2026<Record<string, unknown>>(who.accessToken, "tasks/update", { taskId, inputResponses: { "confirm-size": response } }, TASKS);

async function generate(who: Connection, args: Record<string, unknown>, capabilities: Record<string, unknown> = TASKS) {
  const { result, error } = await rpc2026<TaskAnswer>(who.accessToken, "tools/call", { name: "generate_sales_report", arguments: args }, capabilities);
  expect(error, JSON.stringify(error)).toBeUndefined();
  return result!;
}

/** Calls tasks/get until the task reaches one of `statuses`. */
async function until(who: Connection, taskId: string, statuses: string[]): Promise<TaskAnswer> {
  let task: TaskAnswer | undefined;
  for (let i = 0; i < 60; i++) {
    const { result, error } = await getTask(who, taskId);
    expect(error, JSON.stringify(error)).toBeUndefined();
    task = result!;
    if (statuses.includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Task ${taskId} never reached ${statuses.join(" or ")}; last seen: ${JSON.stringify(task)}`);
}

/** Polls the row itself (as the owner), for a user who can no longer call the server. */
async function untilRow(reportId: string, statuses: string[]): Promise<{ status: string; reason: string | null }> {
  let row: { status: string; reason: string | null } | undefined;
  for (let i = 0; i < 60; i++) {
    row = (await ownerRows("select status, reason from sales_reports where report_id = $1", [reportId]))[0] as typeof row;
    if (row && statuses.includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Report ${reportId} never reached ${statuses.join(" or ")}; last seen: ${JSON.stringify(row)}`);
}

let alice: Connection;
let bob: Connection;
let aliceColleague: Connection;

beforeAll(async () => {
  if (!hasDatabase) return;
  alice = await company();
  bob = await company();
  // A second member of alice's company.
  const other = await connect();
  orgs.push(other.orgId);
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), alice.orgId, other.userId, Date.now())
    .run();
  aliceColleague = await connectTo(other, alice.orgId);
}, 60_000);

afterAll(async () => {
  if (!hasDatabase) return;
  await asOwner(
    ["sales_reports", "order_items", "orders", "products", "customers", "categories"].map((table) => ({
      text: `delete from ${table} where org_id = any($1::text[])`,
      params: [orgs],
    })),
  );
});

describe("the Tasks extension is advertised", () => {
  it("lists io.modelcontextprotocol/tasks in server/discover", async () => {
    const who = await connect();
    const { result } = await rpc2026<{ capabilities: Record<string, unknown> }>(who.accessToken, "server/discover");
    expect(result?.capabilities).toMatchObject({ extensions: { "io.modelcontextprotocol/tasks": {} } });
  });
});

describe("a report's status as a task", () => {
  const state = (over: Partial<ReportState>): ReportState => ({
    report_id: crypto.randomUUID(),
    year: 2024,
    ...LONG,
    status: "running",
    finished: false,
    started_by_you: true,
    current_step: "reading orders",
    pages_done: 2,
    pages_total: 4,
    orders_total: 350,
    run_status: "running",
    reason: null,
    error: null,
    created_at: "2026-12-08T10:00:00Z",
    updated_at: "2026-12-08T10:01:00Z",
    finished_at: null,
    published_at: null,
    summary: null,
    ...over,
  });

  it("reports progress from the run's pages", () => {
    expect(reportAsTask({ state: state({}), report: null })).toMatchObject({
      status: "working",
      statusMessage: "Reading orders: page 2 of 4 (50%).",
      lastUpdatedAt: "2026-12-08T10:01:00Z",
      pollIntervalMs: 5000,
    });
  });

  it("asks a form question, stating the size, while it waits for confirmation", () => {
    const task = reportAsTask({ state: state({ status: "awaiting_confirmation", pages_done: 0 }), report: null });
    expect(task.status).toBe("input_required");
    const form = (task as { inputRequests: TaskAnswer["inputRequests"] }).inputRequests!["confirm-size"]!;
    expect(form.method).toBe("elicitation/create");
    expect(form.params.mode).toBe("form");
    expect(form.params.message).toContain("18 months");
    expect(form.params.message).toContain("350 orders");
    expect(form.params.requestedSchema).toMatchObject({ properties: { confirm: { type: "boolean" } }, required: ["confirm"] });
  });

  it("is cancelled with its reason, and completed with an error for a refused report", () => {
    expect(reportAsTask({ state: state({ status: "cancelled", reason: "Cancelled by the user who started it." }), report: null })).toMatchObject({
      status: "cancelled",
      statusMessage: "Cancelled by the user who started it.",
    });
    const refused = reportAsTask({ state: state({ status: "refused", reason: "Not a member." }), report: null });
    expect(refused).toMatchObject({ status: "completed", result: { isError: true } });
  });
});

describe.skipIf(!hasDatabase)("generate_sales_report as a task", () => {
  let taskId: string;

  it("returns a task handle at once, and tasks/get follows it to the whole saved report", async () => {
    const created = await generate(alice, { year: YEAR });
    expect(created).toMatchObject({ resultType: "task", ttlMs: null, pollIntervalMs: 5000 });
    expect(["working"]).toContain(created.status);
    expect(created.taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.result).toBeUndefined();
    taskId = created.taskId;

    // The task ID is the Workflow instance ID.
    expect((await (await env.SALES_REPORT.get(taskId)).status()).status).toBeTruthy();

    const done = await until(alice, taskId, ["completed", "failed", "cancelled"]);
    expect(done).toMatchObject({ taskId, status: "completed", resultType: "complete" });
    expect(done.pollIntervalMs).toBeUndefined();
    expect(done.result?.isError).toBeFalsy();
    expect(done.result?.structuredContent).toMatchObject({
      report_id: taskId,
      status: "awaiting_approval",
      // Progress was counted before the run read anything, and the run read every page.
      orders_total: ORDERS,
      pages_total: 1,
      pages_done: 1,
      summary: { orders: ORDERS, units: ORDERS * 3, revenue: ORDERS * 30 },
      // The whole saved report, not the status tool's short form.
      report: { year: YEAR, from_month: `${YEAR}-01`, to_month: `${YEAR}-12`, orders: ORDERS, other_products: { products: 0 } },
    });
    expect(done.statusMessage).toContain("approve_report");
    // A later change is later than the creation.
    expect(done.lastUpdatedAt >= done.createdAt).toBe(true);
  }, 120_000);

  it("is the same report the step 13 status tool sees", async () => {
    const status = await callTool(alice.accessToken, "get_report_status", { report_id: taskId });
    expect(status.isError, status.content[0]?.text).toBeFalsy();
    expect((status.structuredContent?.reports as { report_id: string; status: string }[])[0]).toMatchObject({
      report_id: taskId,
      status: "awaiting_approval",
    });
  });

  it("returns the report in progress as the task instead of starting another", async () => {
    expect(await generate(alice, { year: YEAR })).toMatchObject({ resultType: "task", taskId, status: "completed" });
  });

  it("leaves a finished task alone when it is cancelled", async () => {
    const { result, error } = await cancelTask(alice, taskId);
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ resultType: "complete" });
    expect((await getTask(alice, taskId)).result?.status).toBe("completed");
  });
});

describe.skipIf(!hasDatabase)("a report longer than a year waits for the user to confirm it", () => {
  it("asks through the task, and builds it once the user says yes", async () => {
    const who = await company();
    const created = await generate(who, LONG, TASKS_AND_FORMS);
    const waiting = await until(who, created.taskId, ["input_required", "completed", "failed", "cancelled"]);
    expect(waiting.status).toBe("input_required");
    expect(waiting.inputRequests?.["confirm-size"]?.params.message).toContain(`18 months (${LONG.from_month} to ${LONG.to_month})`);
    expect(waiting.inputRequests?.["confirm-size"]?.params.message).toContain(`${ORDERS} orders`);

    // Unknown keys are ignored, and change nothing.
    const ignored = await rpc2026(who.accessToken, "tasks/update", { taskId: created.taskId, inputResponses: { "something-else": {} } }, TASKS);
    expect(ignored.error).toBeUndefined();
    expect((await getTask(who, created.taskId)).result?.status).toBe("input_required");

    expect((await answer(who, created.taskId, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    const done = await until(who, created.taskId, ["completed", "failed", "cancelled"]);
    expect(done.status).toBe("completed");
    const report = (done.result?.structuredContent as { report: { months: unknown[]; orders: number } }).report;
    expect(report.months).toHaveLength(18);
    expect(report.orders).toBe(ORDERS);
  }, 120_000);

  it("is cancelled, with the reason, when the user says no", async () => {
    const who = await company();
    const created = await generate(who, LONG, TASKS_AND_FORMS);
    await until(who, created.taskId, ["input_required"]);
    await answer(who, created.taskId, { action: "decline" });
    const done = await until(who, created.taskId, ["cancelled", "completed", "failed"]);
    expect(done).toMatchObject({ status: "cancelled" });
    expect(done.statusMessage).toContain("chose not to build");
  }, 120_000);

  it("refuses an answer or a cancel from another company, and keeps waiting", async () => {
    const who = await company();
    const created = await generate(who, LONG, TASKS_AND_FORMS);
    await until(who, created.taskId, ["input_required"]);
    const answered = await answer(bob, created.taskId, { action: "accept", content: { confirm: true } });
    expect(answered.error?.code).toBe(-32602);
    expect((await cancelTask(bob, created.taskId)).error?.code).toBe(-32602);
    expect((await getTask(who, created.taskId)).result?.status).toBe("input_required");
    // Tidy up: cancel it as its owner.
    await cancelTask(who, created.taskId);
  }, 120_000);

  it("is cancelled, not built, if its user was removed from the company while it waited", async () => {
    const who = await company();
    const created = await generate(who, LONG, TASKS_AND_FORMS);
    await until(who, created.taskId, ["input_required"]);
    // The user is removed. They can no longer reach the server at all (a
    // removed member gets 403), but an answer they sent just before can still
    // be on its way: send that answer straight to the run.
    await env.AUTH_DB.prepare("delete from member where organizationId = ? and userId = ?").bind(who.orgId, who.userId).run();
    await (await env.SALES_REPORT.get(created.taskId)).sendEvent({
      type: CONFIRM_EVENT,
      payload: { userId: who.userId, requestId: crypto.randomUUID(), confirmed: true },
    });
    const row = await untilRow(created.taskId, ["cancelled", "running", "awaiting_approval", "failed"]);
    expect(row.status).toBe("cancelled");
    expect(row.reason).toContain("was removed from the company while it waited for confirmation");
  }, 120_000);

  it("asks in a plain answer when the client can't show a form, and builds it on the second call", async () => {
    const who = await company();
    const first = (await generate(who, LONG, TASKS)) as unknown as ToolResult & { resultType: string };
    expect(first.resultType).toBe("complete");
    expect(first.structuredContent).toMatchObject({ needs_confirmation: true, months: 18, orders: ORDERS });
    expect(first.content[0]?.text).toContain("confirmed: true");
    // Nothing was started.
    expect(await ownerRows("select 1 from sales_reports where org_id = $1", [who.orgId])).toEqual([]);

    const second = await generate(who, { ...LONG, confirmed: true }, TASKS);
    expect(second).toMatchObject({ resultType: "task", status: "working" });
    expect((await until(who, second.taskId, ["completed", "failed", "cancelled"])).status).toBe("completed");
  }, 120_000);
});

describe.skipIf(!hasDatabase)("tasks/cancel", () => {
  it("cancels a task and terminates its Workflow run", async () => {
    const who = await company();
    const created = await generate(who, LONG, TASKS_AND_FORMS);
    await until(who, created.taskId, ["input_required"]);

    const { result, error } = await cancelTask(who, created.taskId);
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ resultType: "complete" });
    expect((await getTask(who, created.taskId)).result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by the user who started it." });
    // The run itself is stopped.
    let run = "";
    for (let i = 0; i < 20 && run !== "terminated"; i++) {
      run = (await (await env.SALES_REPORT.get(created.taskId)).status()).status;
      if (run !== "terminated") await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(run).toBe("terminated");
    // A late answer changes nothing.
    await answer(who, created.taskId, { action: "accept", content: { confirm: true } });
    expect((await getTask(who, created.taskId)).result?.status).toBe("cancelled");
  }, 120_000);
});

describe.skipIf(!hasDatabase)("a task belongs to the user and company that started it", () => {
  it("refuses another company's task ID with the same error as an unknown one", async () => {
    const alicesTask = (await generate(alice, { year: 2023 })).taskId;

    const fromBob = await getTask(bob, alicesTask);
    const unknown = await getTask(bob, crypto.randomUUID());
    expect(fromBob.result).toBeUndefined();
    expect(fromBob.error?.code).toBe(-32602);
    // Word for word the same once the ID itself is taken out: a guessed ID reveals nothing.
    expect(fromBob.error?.message.replace(alicesTask, "<id>")).toBe(unknown.error?.message.replace(/[0-9a-f-]{36}/, "<id>"));
    // Not even a colleague in the same company reads someone else's task.
    expect((await getTask(aliceColleague, alicesTask)).error?.code).toBe(-32602);
    // And an ID that isn't a UUID never reaches the database.
    expect((await getTask(alice, "not-a-task")).error?.code).toBe(-32602);
  }, 60_000);
});

describe.skipIf(!hasDatabase)("clients without the Tasks extension get the step 13 answer", () => {
  it("answers a 2026-07-28 client that didn't declare tasks with a report_id to follow", async () => {
    const result = (await generate(bob, { year: YEAR }, {})) as unknown as ToolResult & { resultType: string };
    expect(result.resultType).toBe("complete");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ year: YEAR, status: "queued", already_running: false });
    expect(result.content[0]?.text).toContain("get_report_status");
  });

  it("answers a 2025-era client the same way, and start_sales_report still works", async () => {
    const generated = await callTool(bob.accessToken, "generate_sales_report", { year: YEAR });
    expect(generated.isError, generated.content[0]?.text).toBeFalsy();
    // The report bob started above is still in progress, so it is returned again.
    expect(generated.structuredContent).toMatchObject({ year: YEAR, already_running: true });
    const started = await callTool(bob.accessToken, "start_sales_report", { year: YEAR });
    expect(started.structuredContent).toMatchObject({ report_id: generated.structuredContent?.report_id, already_running: true });
  });

  it("refuses a second period starting in the same year while one is in progress", async () => {
    const clash = await callTool(bob.accessToken, "generate_sales_report", { from_month: `${YEAR}-01`, to_month: `${YEAR}-06` });
    expect(clash.isError).toBe(true);
    expect(clash.content[0]?.text).toContain(`already has a report starting in ${YEAR} in progress`);
  });
});
