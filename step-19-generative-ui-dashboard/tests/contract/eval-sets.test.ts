import { beforeAll, describe, expect, it } from "vitest";
import dashboardSet from "../../evals/dashboard-intents.json?raw";
import toolChoiceSet from "../../evals/tool-choice.json?raw";
import { rpc } from "../mcp";
import { type Connection, connect } from "../oauth";

// The eval sets (evals/*.json) name tools, arguments and widgets. A case that
// names a tool the server doesn't have, the wrong widget for it, or an
// argument value its schema would refuse can never pass, and finding that out
// in a paid Claude API run (or a manual pass in three clients) is a waste.
// This checks every case against the server's own tools/list, for free.

type Expect = { tool: string | string[] | null; allowed?: string[]; args?: Record<string, unknown>; widget: string | null };
type EvalSet = { pass_mark: number; cases: { id: string; turns: string[]; expect: Expect }[] };
type JsonSchema = { enum?: unknown[]; items?: JsonSchema; properties?: Record<string, JsonSchema> };
type Tool = { name: string; inputSchema: JsonSchema; _meta?: { ui?: { resourceUri?: string } } };

const SETS: Record<string, EvalSet> = {
  "tool-choice": JSON.parse(toolChoiceSet) as EvalSet,
  "dashboard-intents": JSON.parse(dashboardSet) as EvalSet,
};

let tools: Map<string, Tool>;

beforeAll(async () => {
  const user: Connection = await connect();
  const { result } = await rpc<{ tools: Tool[] }>(user.accessToken, "tools/list", {});
  tools = new Map((result?.tools ?? []).map((tool) => [tool.name, tool]));
});

describe.each(Object.entries(SETS))("eval set %s", (_name, set) => {
  it("has unique case ids and a reachable pass mark", () => {
    const ids = set.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(set.pass_mark).toBeGreaterThan(0);
    expect(set.pass_mark).toBeLessThanOrEqual(set.cases.length);
  });

  it("names only tools the server lists, each with the widget it really shows", () => {
    for (const { id, expect: e } of set.cases) {
      for (const name of [...([] as string[]).concat(e.tool ?? []), ...(e.allowed ?? [])]) {
        expect(tools.has(name), `${id}: no tool ${name}`).toBe(true);
      }
      // The runner checks the widget only for a single expected tool, so check the same here.
      if (typeof e.tool === "string") expect(tools.get(e.tool)?._meta?.ui?.resourceUri ?? null, id).toBe(e.widget);
    }
  });

  it("expects only argument values the tool's schema allows", () => {
    for (const { id, expect: e } of set.cases) {
      if (typeof e.tool !== "string" || !e.args) continue;
      const properties = tools.get(e.tool)?.inputSchema.properties ?? {};
      for (const [arg, value] of Object.entries(e.args)) {
        const property = properties[arg];
        expect(property, `${id}: ${e.tool} has no argument ${arg}`).toBeDefined();
        const choices = property?.enum ?? property?.items?.enum;
        if (choices) for (const item of ([] as unknown[]).concat(value)) expect(choices, `${id}: ${arg}`).toContain(item);
      }
    }
  });
});
