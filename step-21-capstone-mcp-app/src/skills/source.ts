import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { type Skill, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { describeForLog } from "../log";
import { getTenant } from "../tenant/context";
import { loadPlaybook, renderPlaybookSkill } from "./playbook";
import { log } from "../observability/log";
import weeklyReorderSkill from "../../skills/weekly-reorder-review/SKILL.md";
import weeklyReorderTemplate from "../../skills/weekly-reorder-review/references/proposal-template.md";

// Skills over MCP (io.modelcontextprotocol/skills): the server lists skills
// (skills/list), describes one (skills/get) and serves their files
// (resources/read on skill:// URIs). Each entry carries a manifest of every
// file with its SHA-256 digest and size; the client checks the files against
// it and ties the user's approval to it, so a changed file means a new approval.
//
// One source for every skill (the SDK allows one skills extension per server):
// - weekly-reorder-review: shared, the same files for every company,
//   versioned in skills/ next to the tools it uses. It says how to run the
//   weekly review with the inventory tools, and to load the company playbook.
// - company-playbook: written per request for the caller's company from its
//   company_playbook row in Neon. Only the verified company in the token picks
//   it: the URI is the same for everyone and never names a company.

const PREFIX = "stockroom";

type SkillFiles = Record<string, string>;

/** A skill this server serves: its folder under skill://stockroom/ and its files (paths inside that folder). */
type ServedSkill = { path: string; files: SkillFiles };

/** The skills every company gets, the same files for all. */
const SHARED: ServedSkill[] = [
  {
    path: `${PREFIX}/weekly-reorder-review`,
    files: { "SKILL.md": weeklyReorderSkill, "references/proposal-template.md": weeklyReorderTemplate },
  },
];

/** The shared weekly-reorder-review SKILL.md, for get_reorder_playbook (clients without skills). */
export const WEEKLY_REORDER_SKILL = weeklyReorderSkill;

/** The skills this caller may see: the shared ones, plus their company's playbook if it has written one. */
async function skillsFor(ctx: ServerContext): Promise<ServedSkill[]> {
  const tenant = getTenant(ctx);
  let playbook;
  try {
    playbook = await loadPlaybook(tenant);
  } catch (error) {
    // The database or cache didn't answer: still offer the shared skills, and
    // leave the playbook out until it can be read (the client sees -32602 for it).
    log.error("company playbook not loaded", { orgId: tenant.orgId, requestId: tenant.requestId, ...describeForLog(error) });
    return SHARED;
  }
  if (!playbook) return SHARED;
  return [...SHARED, { path: `${PREFIX}/company-playbook`, files: { "SKILL.md": await renderPlaybookSkill(playbook) } }];
}

const uriOf = (skill: ServedSkill, file: string) => `skill://${skill.path}/${file}`;

/** The entry (frontmatter, digests, sizes) computed from the exact bytes served. */
const entryOf = (skill: ServedSkill): Promise<Skill> => skillEntry(skill.path, skill.files);

const source: SkillSource = {
  async list(_params, ctx) {
    const skills = await skillsFor(ctx);
    return { skills: await Promise.all(skills.map(entryOf)) };
  },

  async get(uri, ctx) {
    const skill = (await skillsFor(ctx)).find((candidate) => uriOf(candidate, "SKILL.md") === uri);
    return skill ? entryOf(skill) : undefined;
  },

  async read(uri, ctx) {
    for (const skill of await skillsFor(ctx)) {
      for (const [file, text] of Object.entries(skill.files)) {
        if (uriOf(skill, file) === uri) return { text, mimeType: "text/markdown" };
      }
    }
    return undefined;
  },
};

/**
 * Serves the skills. Every result is marked private: the list and the
 * playbook depend on who is asking, so no shared cache may hand one company's
 * answer to another. A minute of freshness keeps a client from asking on every turn.
 */
export function registerSkills(server: McpServer): void {
  new SkillsExtension({ source, cacheHint: { ttlMs: 60_000, cacheScope: "private" } }).attach(server);
}
