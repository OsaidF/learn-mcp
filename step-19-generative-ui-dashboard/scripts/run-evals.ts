// The tool-choice eval (step 17): does the model pick the right tool, with the
// right arguments and widget, for what Stockroom's people actually ask?
//
//   npm run evals                      every case in evals/tool-choice.json
//   npm run evals -- --only invite     the cases whose id contains "invite"
//   npm run evals:dashboard            every case in evals/dashboard-intents.json (step 19)
//   npm run evals -- --set dashboard-intents --only 8a
//
// --set <name> picks evals/<name>.json. Each set has its own pass mark, and
// its own accepted baseline (evals/baseline.json for tool-choice, which the
// release gate uses; evals/baseline-<name>.json for any other set, if there).
//
// The release gate (step 18): a full run fails (exit 1) when fewer cases pass
// than the pass mark in evals/tool-choice.json OR the last accepted run in
// evals/baseline.json, whichever is higher. So the CI pipeline blocks a
// production release when the pass rate DROPS, not only when it falls below
// the floor. After a better run you accept, raise "passed" in baseline.json
// by hand, in its own reviewed commit; never lower it to make a release pass.
// Exit codes: 0 passed, 1 failed (or a setup problem), 3 out of Claude credits
// (nothing was scored; CI may skip the gate with a warning, CI-CD.md).
//
// Each case is sent to the Claude API with your DEPLOYED staging server
// attached through the MCP connector, signed in as the eval manager or staff
// member (npm run evals:setup makes them). Anthropic connects to /mcp with
// that user's access token and runs the tools the model calls, so the model
// sees exactly the names, descriptions and schemas a client sees. The script
// then checks which tool was called and writes a results table to
// evals/results/.
//
// Needs: an Anthropic credential (ANTHROPIC_API_KEY in .dev.vars, in your
// environment, or `ant auth login`), and .env.evals from npm run evals:setup.
// COSTS MONEY: every case is one or more Claude API requests carrying all the
// tool definitions; the script prints an estimate at the end. Tool calls are
// real: they write to the eval company, never to yours.
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { accessToken, fail, mcp, readEnvFile, readEvalSettings } from "./lib/eval-client.ts";

// ------------------------------------------------------------------ the cases

const Case = z.object({
  id: z.string(),
  // Which of a set's intents the case belongs to (the dashboard set groups them by DASHBOARD.md's ten).
  intent: z.string().optional(),
  who: z.enum(["manager", "staff"]),
  turns: z.array(z.string().min(1)).min(1),
  expect: z.object({
    tool: z.union([z.string(), z.array(z.string()).min(1), z.null()]),
    allowed: z.array(z.string()).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    widget: z.string().nullable(),
  }),
});
type Case = z.infer<typeof Case>;
const EvalSet = z.object({ pass_mark: z.number().int(), cases: z.array(Case).min(1) });

const setIndex = process.argv.indexOf("--set");
const SET = setIndex > 0 ? process.argv[setIndex + 1] : "tool-choice";
// A set name, not a path: evals/<name>.json and nothing else.
if (!SET || !/^[a-z0-9-]+$/.test(SET) || !existsSync(`evals/${SET}.json`)) fail(`No eval set evals/${SET}.json.`);
const evalSet = EvalSet.parse(JSON.parse(readFileSync(`evals/${SET}.json`, "utf8")));
const onlyIndex = process.argv.indexOf("--only");
const only = onlyIndex > 0 ? process.argv[onlyIndex + 1] : undefined;
const cases = only ? evalSet.cases.filter((c) => c.id.includes(only)) : evalSet.cases;
if (cases.length === 0) fail(`No case id contains "${only}".`);

// -------------------------------------------------------------- the settings

// Exit code for "the Claude API has no credits": no case was scored, so the
// result says nothing about the tools. CI's release gate treats it as a skip
// (with a warning) unless EVALS_SKIP_WHEN_NO_CREDITS is "false"; any other
// non-zero exit blocks the release.
const NO_CREDITS_EXIT = 3;

// The model the eval runs on. Claude Opus 5.5 by default; set EVAL_MODEL to compare another.
const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
// Per million tokens, for the cost estimate (Claude Opus 5.5; cache writes are 1.25x input).
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
};
const SERVER_NAME = "stockroom";
// Cases that share the staff member's one draft order run one after another, never at the same time.
const SERIAL = (c: Case) => c.id.startsWith("draft-");
const PARALLEL = 3;

const settings = readEvalSettings();
// The bar a full run must reach: the pass mark, or the accepted baseline if higher.
const Baseline = z.object({ passed: z.number().int().min(0) });
const baselineFile = SET === "tool-choice" ? "evals/baseline.json" : `evals/baseline-${SET}.json`;
const baseline = existsSync(baselineFile) ? Baseline.parse(JSON.parse(readFileSync(baselineFile, "utf8"))).passed : 0;
const required = Math.max(evalSet.pass_mark, baseline);
const base = settings.EVAL_SERVER_URL;
// .dev.vars first (as the step asks), else the SDK's own lookup: ANTHROPIC_API_KEY or an `ant auth login` profile.
const apiKey = readEnvFile(".dev.vars").ANTHROPIC_API_KEY || undefined;
// With the .dev.vars key, ignore any ANTHROPIC_AUTH_TOKEN or ANTHROPIC_BASE_URL another tool set in this
// shell (a coding assistant's own session, say), so the eval is billed to your key and nothing else.
// Without one, refuse to fall back to a token and proxy another tool set in this shell (a coding
// assistant's own session, say): the run would be billed to that tool, not to you.
if (!apiKey && !process.env.ANTHROPIC_API_KEY && (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_BASE_URL)) {
  fail(
    "No Anthropic API key of your own: add ANTHROPIC_API_KEY=... to .dev.vars (see .dev.vars.example).\n" +
      "This shell has ANTHROPIC_AUTH_TOKEN or ANTHROPIC_BASE_URL from another tool, and the evals won't run on those.",
  );
}
const client = new Anthropic(apiKey ? { apiKey, authToken: null, baseURL: "https://api.anthropic.com" } : {});

const today = new Date().toISOString().slice(0, 10);
// Deliberately short: the point is to test the tools' own names and descriptions,
// as a chat client would see them, not to coach the model in the prompt.
const SYSTEM = `You are a helpful assistant. The user works at a company that uses Stockroom, and the Stockroom server is connected. Today is ${today}.`;

// ------------------------------------------------------------------ scoring

/** Does the call's value contain everything the case expects? Strings: contains, any case. */
function matches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "string") return typeof actual === "string" && actual.toLowerCase().includes(expected.toLowerCase());
  if (typeof expected === "number" || typeof expected === "boolean") return actual === expected;
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((item) => actual.some((candidate) => matches(item, candidate)));
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return Object.entries(expected).every(([key, value]) => matches(value, (actual as Record<string, unknown>)[key]));
  }
  return expected === actual;
}

type Call = { name: string; input: unknown };
type Outcome = {
  id: string;
  who: Case["who"];
  prompt: string;
  expected: string;
  called: string[];
  pass: boolean;
  notes: string[];
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

function score(testCase: Case, calls: Call[], widgets: Map<string, string | null>): { pass: boolean; notes: string[] } {
  const { tool, allowed = [], args, widget } = testCase.expect;
  if (tool === null) {
    const wrong = calls.filter((call) => !allowed.includes(call.name));
    return wrong.length === 0 ? { pass: true, notes: [] } : { pass: false, notes: [`should call no tool, called ${wrong.map((c) => c.name).join(", ")}`] };
  }
  const acceptable = ([] as string[]).concat(tool);
  const hit = calls.find((call) => acceptable.includes(call.name));
  if (!hit) return { pass: false, notes: [calls.length ? "wrong tool" : "called no tool"] };

  const notes: string[] = [];
  if (calls[0]?.name !== hit.name) notes.push(`first called ${calls[0]?.name}`);
  const argsOk = !args || matches(args, hit.input);
  if (!argsOk) notes.push(`arguments: ${JSON.stringify(hit.input).slice(0, 160)}`);
  // The widget comes from the tool itself (its _meta.ui), so this catches a broken link, not the model.
  const widgetOk = acceptable.length > 1 || (widgets.get(hit.name) ?? null) === widget;
  if (!widgetOk) notes.push(`widget ${widgets.get(hit.name)} instead of ${widget}`);
  return { pass: argsOk && widgetOk, notes };
}

// ------------------------------------------------------------------ running

async function runCase(testCase: Case, tokens: Record<Case["who"], string>, widgets: Map<string, string | null>): Promise<Outcome> {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  let lastTurnCalls: Call[] = [];
  const notes: string[] = [];

  try {
    for (const turn of testCase.turns) {
      messages.push({ role: "user", content: turn });
      lastTurnCalls = [];
      // A long turn can pause (pause_turn); sending the conversation back resumes it.
      for (let round = 0; round < 5; round++) {
        const response = await client.beta.messages
          .stream({
            model: MODEL,
            max_tokens: 64000,
            betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
            // If a safety classifier declines, the API retries on a fallback model in the same call.
            fallbacks: "default",
            output_config: { effort: "medium" },
            // Caches the tool definitions and system prompt between cases (the biggest part of each request).
            cache_control: { type: "ephemeral" },
            system: SYSTEM,
            mcp_servers: [{ type: "url", url: `${base}/mcp`, name: SERVER_NAME, authorization_token: tokens[testCase.who] }],
            tools: [{ type: "mcp_toolset", mcp_server_name: SERVER_NAME }],
            messages,
          })
          .finalMessage();
        usage.input += response.usage.input_tokens;
        usage.output += response.usage.output_tokens;
        usage.cacheRead += response.usage.cache_read_input_tokens ?? 0;
        usage.cacheWrite += response.usage.cache_creation_input_tokens ?? 0;
        messages.push({ role: "assistant", content: response.content });
        for (const block of response.content) {
          if (block.type === "mcp_tool_use") lastTurnCalls.push({ name: block.name, input: block.input });
        }
        if (response.stop_reason === "refusal") notes.push("refused");
        if (response.stop_reason !== "pause_turn") break;
      }
    }
  } catch (error) {
    // An account problem would fail every case the same way, so stop the run and write no results.
    // Out of credits gets its OWN exit code (NO_CREDITS_EXIT), so the CI release gate can tell
    // "couldn't run the evals" from "the evals ran and failed", and may skip only the first.
    // A rejected or unauthorised key still exits 1: that is a setup mistake, never a skip.
    if (error instanceof Anthropic.APIError && /credit balance/i.test(error.message)) {
      console.error(
        `The Claude API refused the request because the credit balance is too low, so no case was scored:\n  ${error.message}\n` +
          "Add credits to the key's Console organization (Plans & Billing), then run the evals again.",
      );
      process.exit(NO_CREDITS_EXIT);
    }
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      fail(
        `The Claude API refused the request, so the run stopped before scoring anything:\n  ${error.message}\n` +
          "Check the key in .dev.vars and that its Console organization has credits (Plans & Billing).",
      );
    }
    // One case failing (rate limit, network) is recorded, and the rest still run.
    const reason =
      error instanceof Anthropic.RateLimitError ? "rate limited"
      : error instanceof Anthropic.AuthenticationError ? "Anthropic credential rejected"
      : error instanceof Anthropic.APIError ? `API error ${error.status}: ${error.message}`
      : String(error);
    return { ...describeCase(testCase), called: lastTurnCalls.map((c) => c.name), pass: false, notes: [`error: ${reason}`], usage };
  }

  const result = score(testCase, lastTurnCalls, widgets);
  return { ...describeCase(testCase), called: lastTurnCalls.map((c) => c.name), pass: result.pass && !notes.includes("refused"), notes: [...notes, ...result.notes], usage };
}

const describeCase = (testCase: Case) => ({
  id: testCase.id,
  who: testCase.who,
  prompt: testCase.turns.at(-1)!,
  expected: testCase.expect.tool === null ? "(no tool)" : ([] as string[]).concat(testCase.expect.tool).join(" or "),
});

async function inPool<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

// ------------------------------------------------------------------ main

// A free call first, so a missing or wrong credential stops here instead of failing every case.
try {
  await client.models.retrieve(MODEL);
} catch (error) {
  // Out of credits is its own exit code here too (see NO_CREDITS_EXIT).
  if (error instanceof Anthropic.APIError && /credit balance/i.test(error.message)) {
    console.error(
      `The Claude API refused the request because the credit balance is too low, so no case was scored:\n  ${error.message}\n` +
        "Add credits to the key's Console organization (Plans & Billing), then run the evals again.",
    );
    process.exit(NO_CREDITS_EXIT);
  }
  fail(
    `Can't reach the Claude API (${error instanceof Error ? error.message : String(error)}).\n` +
      "Sign in with `ant auth login`, or add ANTHROPIC_API_KEY=... to .dev.vars (see .dev.vars.example).",
  );
}

console.log(`Signing in the eval manager and staff member on ${base}...`);
const tokens = {
  manager: await accessToken(base, { email: settings.EVAL_MANAGER_EMAIL, password: settings.EVAL_MANAGER_PASSWORD }, settings.EVAL_ORG_ID),
  staff: await accessToken(base, { email: settings.EVAL_STAFF_EMAIL, password: settings.EVAL_STAFF_PASSWORD }, settings.EVAL_ORG_ID),
};
// Which widget each tool shows, from the server itself.
const listed = await mcp<{ tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] }>(base, tokens.manager, "tools/list");
const widgets = new Map(listed.tools.map((tool) => [tool.name, tool._meta?.ui?.resourceUri ?? null]));

console.log(`Running ${cases.length} case(s) on ${MODEL}...`);
const progress = async (testCase: Case) => {
  const outcome = await runCase(testCase, tokens, widgets);
  console.log(`  ${outcome.pass ? "PASS" : "FAIL"}  ${outcome.id}  ${outcome.called.join(", ") || "(no tool)"}${outcome.notes.length ? `  [${outcome.notes.join("; ")}]` : ""}`);
  return outcome;
};
const [serial, parallel] = await Promise.all([inPool(cases.filter(SERIAL), 1, progress), inPool(cases.filter((c) => !SERIAL(c)), PARALLEL, progress)]);
// Back in the order of the eval set.
const byId = new Map([...serial, ...parallel].map((o) => [o.id, o]));
const outcomes = cases.map((c) => byId.get(c.id)!);

// ------------------------------------------------------------------ the report

const passed = outcomes.filter((o) => o.pass).length;
const total = outcomes.reduce(
  (sum, o) => ({ input: sum.input + o.usage.input, output: sum.output + o.usage.output, cacheRead: sum.cacheRead + o.usage.cacheRead, cacheWrite: sum.cacheWrite + o.usage.cacheWrite }),
  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
);
const price = PRICES[MODEL];
const cost = price
  ? (total.input * price.input + total.cacheWrite * price.input * 1.25 + total.cacheRead * price.cacheRead + total.output * price.output) / 1_000_000
  : null;

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 110);
const fullRun = cases.length === evalSet.cases.length;
const lines = [
  `# ${SET === "tool-choice" ? "Tool-choice" : SET} eval: Claude API, ${today}`,
  "",
  `- **Result:** ${passed} of ${outcomes.length} passed${fullRun ? ` (needs ${required}: pass mark ${evalSet.pass_mark}, baseline ${baseline}: ${passed >= required ? "PASS" : "FAIL"})` : " (partial run)"}`,
  `- **Model:** ${MODEL}, effort medium, through the MCP connector`,
  `- **Server:** ${base}/mcp, as the eval company's manager (admin) and staff (member)`,
  `- **Tokens:** ${total.input.toLocaleString()} input, ${total.cacheWrite.toLocaleString()} cache write, ${total.cacheRead.toLocaleString()} cache read, ${total.output.toLocaleString()} output` +
    (cost === null ? "" : ` (about $${cost.toFixed(2)})`),
  "",
  "| Result | Case | Who | Prompt (last turn) | Expected | Called | Notes |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...outcomes.map(
    (o) => `| ${o.pass ? "✅" : "❌"} | ${o.id} | ${o.who} | ${cell(o.prompt)} | ${o.expected} | ${o.called.join(", ") || "(none)"} | ${cell(o.notes.join("; "))} |`,
  ),
  "",
];
mkdirSync("evals/results", { recursive: true });
// tool-choice keeps its old file name, which CI reads.
const name = `evals/results/claude-api-${SET === "tool-choice" ? "" : `${SET}-`}${today}${fullRun ? "" : `-${only}`}`;
writeFileSync(`${name}.md`, lines.join("\n"));
writeFileSync(`${name}.json`, JSON.stringify({ date: today, model: MODEL, server: base, passed, total: outcomes.length, outcomes }, null, 2) + "\n");

console.log(`\n${passed}/${outcomes.length} passed. Results: ${name}.md${cost === null ? "" : `  (about $${cost.toFixed(2)})`}`);
if (fullRun && passed < required) {
  console.error(`Release gate: ${passed} passed, below the required ${required} (pass mark ${evalSet.pass_mark}, baseline ${baseline}).`);
  process.exit(1);
}
