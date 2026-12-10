// Releases with Worker versions (step 18, RELEASE.md): upload, canary,
// promote, status and rollback, for one environment at a time.
//
//   npm run release -- <staging|production> upload       upload this code as a new version, tagged
//                                                       v<package.json version>, serving NO traffic yet
//   npm run release -- <staging|production> canary 10   send 10% of requests to the newest version,
//                                                       the rest to the version serving now
//   npm run release -- <staging|production> promote      send 100% to the newest version
//   npm run release -- <staging|production> status       which versions serve what share right now
//   npm run release -- <staging|production> rollback [version-id]
//                                                       back to the previous version (or the one
//                                                       given), at once, for every request
//
// Why versions and not plain `wrangler deploy`: deploy uploads AND sends all
// traffic to the new code in one step. Upload-then-canary lets a release meet
// a small share of real requests first, while the old version keeps serving
// the rest, and rollback is one command because the old version still exists.
//
// What a version does NOT cover (so these releases use plain deploy, at 100%):
// cron triggers, routes and custom domains (deployment settings, not part of
// a version), and a new Durable Object class or a changed "exports" entry.
// Database migrations are never rolled back by this script either: they run
// BEFORE the upload and are additive, so the old and new versions both work
// on the migrated schema during a canary and after a rollback.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const ENVS = ["staging", "production"] as const;
type Env = (typeof ENVS)[number];

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [envArg, command, arg] = process.argv.slice(2);
if (!ENVS.includes(envArg as Env) || !command) {
  fail("Usage: npm run release -- <staging|production> <upload|canary <percent>|promote|status|rollback [version-id]>");
}
const env = envArg as Env;

/** Runs wrangler for this environment. `show` streams its output; otherwise it is returned. */
function wrangler(args: string[], show = false): string {
  const output = execFileSync(process.execPath, [WRANGLER, ...args, "--env", env], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: show ? ["inherit", "inherit", "inherit"] : ["ignore", "pipe", "inherit"],
  });
  return output ?? "";
}

/** JSON from a wrangler --json command (wrangler may print a banner first). */
function wranglerJson<T>(args: string[]): T {
  const out = wrangler([...args, "--json"]);
  const start = out.search(/[[{]/);
  return JSON.parse(out.slice(start)) as T;
}

type Version = { id: string; number: number; metadata: { created_on: string }; annotations?: Record<string, string> };
type Deployment = { versions: { version_id: string; percentage: number }[]; created_on: string };

const label = (v: Version | undefined) => (v ? `#${v.number} ${v.annotations?.["workers/tag"] ?? "(no tag)"} ${v.id}` : "(unknown)");

function versions(): Version[] {
  return wranglerJson<Version[]>(["versions", "list"]).sort((a, b) => b.number - a.number);
}
function current(): Deployment {
  return wranglerJson<Deployment>(["deployments", "status"]);
}
function newest(): Version {
  const list = versions();
  if (!list[0]) fail(`No versions of the ${env} Worker yet. Run: npm run release -- ${env} upload`);
  return list[0];
}

function showStatus(): void {
  const all = new Map(versions().map((v) => [v.id, v]));
  const deployment = current();
  console.log(`${env}: deployed ${deployment.created_on}`);
  for (const { version_id, percentage } of deployment.versions) {
    console.log(`  ${String(percentage).padStart(3)}%  ${label(all.get(version_id))}`);
  }
  const latest = newest();
  if (!deployment.versions.some((v) => v.version_id === latest.id)) console.log(`  newest version ${label(latest)} is uploaded but serves no traffic`);
}

/** Sends traffic to the newest version: `percent` to it, the rest to whatever serves most now. */
function shift(percent: number, message: string): void {
  const target = newest();
  const serving = current().versions.filter((v) => v.version_id !== target.id).sort((a, b) => b.percentage - a.percentage)[0];
  const specs = percent === 100 || !serving ? [`${target.id}@100%`] : [`${target.id}@${percent}%`, `${serving.version_id}@${100 - percent}%`];
  wrangler(["versions", "deploy", ...specs, "--message", message, "--yes"], true);
  showStatus();
}

switch (command) {
  case "upload": {
    const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    const tag = `v${version}`;
    if (versions().some((v) => v.annotations?.["workers/tag"] === tag)) {
      fail(`${env} already has a version tagged ${tag}. Bump "version" in package.json and add a CHANGELOG.md entry first.`);
    }
    execFileSync(process.execPath, [join(ROOT, "scripts", "build-widgets.ts")], { cwd: ROOT, stdio: "inherit" });
    wrangler(["versions", "upload", "--tag", tag, "--message", `release ${tag}`], true);
    console.log(`\nUploaded ${tag} to ${env}. It serves no traffic until: npm run release -- ${env} canary 10`);
    showStatus();
    break;
  }
  case "canary": {
    const percent = Number(arg);
    if (!Number.isInteger(percent) || percent < 1 || percent > 99) fail("canary takes a whole percentage from 1 to 99, e.g. canary 10");
    shift(percent, `canary ${percent}%`);
    break;
  }
  case "promote":
    shift(100, "promote to 100%");
    break;
  case "status":
    showStatus();
    break;
  case "rollback": {
    // Without an ID, wrangler rolls back to the version that served before this deployment.
    if (arg && !/^[0-9a-f-]{36}$/.test(arg)) fail("rollback takes a version ID (see: npm run release -- <env> status, or wrangler versions list)");
    wrangler(["rollback", ...(arg ? [arg] : []), "--message", "rollback", "--yes"], true);
    showStatus();
    break;
  }
  default:
    fail(`Unknown command ${command}. Use upload, canary <percent>, promote, status or rollback.`);
}
