import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
          // The auth schema, read here in Node and applied in test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});
