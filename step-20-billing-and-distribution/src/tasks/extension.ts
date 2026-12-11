import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { hasScope, missingScopeMessage, scopesOf } from "../auth/scopes";

// The MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663), the
// protocol side only. What a task IS for this server (a sales report run) lives
// in src/reports/task.ts.
//
// How a task works, from the extension's docs:
//   1. The client lists the extension in every request's client capabilities;
//      the server lists it in server/discover.
//   2. For long work, tools/call answers with a CreateTaskResult
//      (resultType: "task") instead of the usual result: a taskId, a status,
//      timestamps, ttlMs and pollIntervalMs. Only to a client that declared
//      the extension on THIS request; anyone else gets an ordinary result.
//   3. The client calls tasks/get until the status is final (completed,
//      failed or cancelled). A completed task's `result` is exactly what
//      tools/call would have returned had it waited.
//   4. A task that needs the user moves to input_required, and tasks/get then
//      carries inputRequests (here: an elicitation form). The client answers
//      with tasks/update; the server acknowledges with an empty result and
//      ignores keys it doesn't know or has already had.
//   5. tasks/cancel asks the server to stop. Cooperative: the server
//      acknowledges, and the task may still end some other way.
//
// The SDK has no server runtime for this extension (its older built-in tasks,
// tasks/result and execution.taskSupport, were removed from the 2026-07-28
// spec), so the few messages are defined here with Zod. The SDK does allow a
// tools/call handler to return resultType "task" unchanged, and lets
// tasks/get be registered as a custom method.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

export const TaskStatus = z.enum(["working", "input_required", "completed", "failed", "cancelled"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** The fields every task carries (the extension's Task type). */
export type Task = {
  taskId: string;
  status: TaskStatus;
  /** Progress or the reason it stopped, in words. The extension has no percentage field. */
  statusMessage?: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  lastUpdatedAt: string;
  /** How long the task can be read after it was created; null means no limit. */
  ttlMs: number | null;
  /** How long the client should wait between tasks/get calls. */
  pollIntervalMs?: number;
};

/** A form the client shows the user: the 2026-07-28 elicitation request, in form mode. */
export type FormInputRequest = {
  method: "elicitation/create";
  params: { mode: "form"; message: string; requestedSchema: Record<string, unknown> };
};

/** What tasks/get returns: the task, plus its questions, its result or its JSON-RPC error. */
export type DetailedTask =
  | (Task & { status: "working" | "cancelled" })
  | (Task & { status: "input_required"; inputRequests: Record<string, FormInputRequest> })
  | (Task & { status: "completed"; result: Record<string, unknown> })
  | (Task & { status: "failed"; error: { code: number; message: string } });

/** tasks/get's and tasks/cancel's params. Task IDs here are UUIDs, but the extension allows any string, so only the length is capped. */
const TaskIdParams = z.object({ taskId: z.string().min(1).max(200) });

/**
 * tasks/update's answers, keyed like the task's inputRequests. The SDK lifts
 * inputResponses out of the params before a handler runs (it is reserved
 * wire material, as on a retried tools/call) and hands it over as
 * ctx.mcpReq.inputResponses, so the params hold only the task ID. Each answer
 * is checked by whoever asked the question.
 */
const InputResponses = z.record(z.string().max(100), z.unknown()).refine((r) => Object.keys(r).length <= 20, "Too many answers.");

/** The user's answer to a form: an elicitation result. */
export const FormAnswer = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});
export type FormAnswer = z.infer<typeof FormAnswer>;

// The client's per-request capabilities, as the SDK hands them to handlers
// (ctx.mcpReq.envelope). Read loosely: only the extensions map matters here.
const Envelope = z.looseObject({
  "io.modelcontextprotocol/clientCapabilities": z
    .looseObject({
      extensions: z.record(z.string(), z.unknown()).optional(),
      elicitation: z.looseObject({ form: z.unknown().optional(), url: z.unknown().optional() }).optional(),
    })
    .optional(),
});

/**
 * Did the client declare the Tasks extension on THIS request? Only then may a
 * tool answer with a task. A 2025-era client (initialize handshake, no
 * per-request capabilities) never has, so it always gets ordinary results.
 */
export function clientSupportsTasks(ctx: ServerContext): boolean {
  const envelope = Envelope.safeParse(ctx.mcpReq.envelope ?? {});
  if (!envelope.success) return false;
  const extensions = envelope.data["io.modelcontextprotocol/clientCapabilities"]?.extensions;
  return extensions !== undefined && TASKS_EXTENSION in extensions;
}

/**
 * Can the client show the user a form (elicitation, form mode) on this
 * request? An empty elicitation capability means form mode. Without it, a
 * question in inputRequests could never be answered, so the tool asks in its
 * plain answer instead.
 */
export function clientSupportsForms(ctx: ServerContext): boolean {
  const envelope = Envelope.safeParse(ctx.mcpReq.envelope ?? {});
  const elicitation = envelope.success ? envelope.data["io.modelcontextprotocol/clientCapabilities"]?.elicitation : undefined;
  if (!elicitation) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * Can the client open a link for the user (elicitation, URL mode) on this
 * request? Only if it declared elicitation.url: unlike form mode, an empty
 * capability does NOT mean URL mode. Used by change_plan to send the user to
 * Stripe's page outside the chat (step 20).
 */
export function clientSupportsUrlElicitation(ctx: ServerContext): boolean {
  const envelope = Envelope.safeParse(ctx.mcpReq.envelope ?? {});
  const elicitation = envelope.success ? envelope.data["io.modelcontextprotocol/clientCapabilities"]?.elicitation : undefined;
  return elicitation?.url !== undefined;
}

/**
 * What the client declared on this request, for the logs: whether it sent
 * per-request capabilities at all (a 2025-era client doesn't), which
 * extensions it listed (names only, never their settings) and whether it can
 * show forms. Shows why a client got a task or the plain fallback.
 */
export function clientCapabilitySummary(ctx: ServerContext): { declared: boolean; extensions: string[]; tasks: boolean; forms: boolean } {
  const envelope = Envelope.safeParse(ctx.mcpReq.envelope ?? {});
  const caps = envelope.success ? envelope.data["io.modelcontextprotocol/clientCapabilities"] : undefined;
  return {
    declared: caps !== undefined,
    extensions: Object.keys(caps?.extensions ?? {}).slice(0, 20),
    tasks: clientSupportsTasks(ctx),
    forms: clientSupportsForms(ctx),
  };
}

/** The answer to tools/call when the work continues as a task. */
export function createTaskResult(task: Task): Task & { resultType: "task" } {
  return { resultType: "task", ...task };
}

/**
 * The error tasks/get gives for a task ID the caller can't read. One message
 * whether it doesn't exist, belongs to someone else or to another company, so
 * a guessed ID reveals nothing.
 */
export function taskNotFound(taskId: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${taskId} was found for this user.`);
}

/**
 * What a kind of task does for each method. Each returns false (or null) when
 * the caller can't see the task, which becomes the same "not found" error
 * for every method, so a guessed ID reveals nothing.
 */
export type TaskHandlers = {
  get(taskId: string, ctx: ServerContext): Promise<DetailedTask | null>;
  update(taskId: string, inputResponses: Record<string, unknown>, ctx: ServerContext): Promise<boolean>;
  cancel(taskId: string, ctx: ServerContext): Promise<boolean>;
};

/**
 * Advertises the extension and answers tasks/get, tasks/update and
 * tasks/cancel. Must run before the server connects, like every registration
 * in createServer().
 */
export function registerTasksExtension(server: McpServer, handlers: TaskHandlers): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
  server.server.setRequestHandler("tasks/get", { params: TaskIdParams }, async ({ taskId }, ctx) => {
    const task = await handlers.get(taskId, ctx);
    if (!task) throw taskNotFound(taskId);
    return task;
  });
  // Both acknowledge with an empty result; what happened shows in the next tasks/get.
  server.server.setRequestHandler("tasks/update", { params: TaskIdParams }, async ({ taskId }, ctx) => {
    requireWriteScope(ctx, "tasks/update");
    const answers = InputResponses.safeParse(ctx.mcpReq.inputResponses ?? {});
    if (!answers.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "inputResponses must map each question's key to its answer (at most 20).");
    if (!(await handlers.update(taskId, answers.data, ctx))) throw taskNotFound(taskId);
    return {};
  });
  server.server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async ({ taskId }, ctx) => {
    requireWriteScope(ctx, "tasks/cancel");
    if (!(await handlers.cancel(taskId, ctx))) throw taskNotFound(taskId);
    return {};
  });
}

/** JSON-RPC error code for a request this connection's scopes don't allow (403). */
const InsufficientScope = -32003;

/**
 * Second guard for the task methods that change a report (the first is /mcp's
 * 403 insufficient_scope, src/auth/identity.ts): answering its question or
 * cancelling it needs sales:write. tasks/get only reads, and needs sales:read,
 * which every request already has.
 */
function requireWriteScope(ctx: ServerContext, method: string): void {
  if (!hasScope(scopesOf(ctx), "sales:write")) throw new ProtocolError(InsufficientScope, missingScopeMessage("sales:write", method));
}
