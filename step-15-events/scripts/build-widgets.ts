// Builds every widget into one self-contained HTML file the Worker serves as
// a ui:// resource (src/widgets/resources.ts).
//
//   npm run build:widgets
//
// Each folder in widgets/ with an index.html is a widget (shared/ is not).
// widgets/orders-table/index.html becomes widgets/dist/orders-table.html.
// npm run dev, npm test and npm run deploy run this first, so the Worker
// never bundles a stale or missing widget.
//
// It fails if a widget comes out with anything the host's sandbox would block
// (an external script, stylesheet or font), or if it grows past SIZE_BUDGET.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";

const WIDGETS_DIR = resolve("widgets");
const OUT_DIR = join(WIDGETS_DIR, "dist");
const TEMP_DIR = join(WIDGETS_DIR, "dist", ".tmp");

// The host downloads the widget's HTML when it shows it. Most of a widget is
// fixed cost: the MCP Apps runtime (the standard MCP client and its schemas,
// about 240 KB) plus React and Zod (about 210 KB), roughly 125 KB gzipped. The
// budget leaves room for the widget itself and fails the build if one
// accidentally pulls in a heavy library (a chart or date package, say).
// (The ~130 KB limit in the build-mcp-app skill is a different one: it is for
// the tool result the host passes in, which list_orders keeps far below.)
const SIZE_BUDGET = 600 * 1024;

// Anything the iframe would try to fetch from elsewhere. Links inside the
// widget's text are fine; these are the tags that load code or styles.
const EXTERNAL_LOAD = /<(script|link|img|iframe)\b[^>]*\b(src|href)=["']?(https?:)?\/\//i;

const names = (await readdir(WIDGETS_DIR, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && entry.name !== "dist" && existsSync(join(WIDGETS_DIR, entry.name, "index.html")))
  .map((entry) => entry.name)
  .sort();

if (names.length === 0) {
  console.error("No widgets found: expected widgets/<name>/index.html.");
  process.exit(1);
}

await rm(OUT_DIR, { recursive: true, force: true });
await mkdir(OUT_DIR, { recursive: true });

let failed = false;
for (const name of names) {
  const tempOut = join(TEMP_DIR, name);
  await build({
    configFile: join(WIDGETS_DIR, "vite.config.ts"),
    root: join(WIDGETS_DIR, name),
    // Relative paths in the HTML, so nothing points at the Worker's own origin.
    base: "./",
    logLevel: "warn",
    build: { outDir: tempOut, emptyOutDir: true },
  });

  const html = await readFile(join(tempOut, "index.html"), "utf8");
  const leftovers = (await readdir(tempOut)).filter((file) => file !== "index.html");
  const size = Buffer.byteLength(html);
  const problems = [
    leftovers.length > 0 ? `extra files were not inlined: ${leftovers.join(", ")}` : null,
    EXTERNAL_LOAD.test(html) ? "it loads something from another origin, which the host's sandbox blocks" : null,
    size > SIZE_BUDGET ? `${kb(size)} is over the ${kb(SIZE_BUDGET)} budget` : null,
  ].filter((problem): problem is string => problem !== null);

  if (problems.length > 0) {
    failed = true;
    console.error(`✗ ${name}: ${problems.join("; ")}`);
  } else {
    await writeFile(join(OUT_DIR, `${name}.html`), html);
    console.log(`✓ widgets/dist/${name}.html  ${kb(size)} (${kb(gzipSync(html).length)} gzipped)`);
  }
}

await rm(TEMP_DIR, { recursive: true, force: true });
if (failed) process.exit(1);

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}
