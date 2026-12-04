import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The database the sales tests use: TEST_DATABASE_URL if set, otherwise
// DATABASE_URL from .dev.vars (your step-05-dev branch, never the graded
// step-05 branch). With neither, the tests that need Postgres are skipped and
// the rest still run. The tests only add rows for their own throwaway
// companies and delete them afterwards.
function testDatabaseUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (!existsSync(".dev.vars")) return "";
  return parseEnv(readFileSync(".dev.vars", "utf8")).DATABASE_URL ?? "";
}

// Run the tests inside the real Workers runtime (workerd, via Miniflare),
// using the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // A fixed test-only secret, so the tests don't depend on .dev.vars.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // Tests talk to http://localhost:8787, not the deployed URL in wrangler.jsonc.
          BETTER_AUTH_URL: "http://localhost:8787",
          DATABASE_URL: testDatabaseUrl(),
          // The auth schema, read here in Node and applied in test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});
