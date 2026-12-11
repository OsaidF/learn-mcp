import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The databases the sales tests use, from .env (the step-18-dev branch in Neon project learn-mcp-3; the
// step-10, step-09, step-08, step-07, step-06 and step-05 branches are never touched). A variable already set in
// the environment wins, so CI can point the tests elsewhere.
// - CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: the connector
//   role (stockroom_app). The Worker under test uses it through its HYPERDRIVE
//   binding, exactly as in production, so the tests see what the role sees.
// - MIGRATION_DATABASE_URL: the owner role, given to the tests only as
//   TEST_OWNER_DATABASE_URL, to create and delete their throwaway companies.
//   The Worker's own code never reads it.
// With either missing, the tests that need Postgres are skipped and the rest
// still run.
const fileEnv = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
const setting = (name: string): string => process.env[name] ?? fileEnv[name] ?? "";
const connectorUrl = setting("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
const ownerUrl = setting("MIGRATION_DATABASE_URL");
const hasDatabase = Boolean(connectorUrl && ownerUrl);
// The enterprise retailer's own database (its dev branch), for the cross-tier
// tests: the connector for its TENANT_DB_RETAILER binding, and its owner for
// seeding. Without both, the cross-tier tests are skipped.
const retailerConnectorUrl = setting("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_RETAILER");
const retailerOwnerUrl = setting("TENANT_DB_RETAILER_MIGRATION_URL");
const hasRetailer = Boolean(retailerConnectorUrl && retailerOwnerUrl);

// The Cloudflare test plugin reads the local Hyperdrive connection string
// from the process environment (as wrangler dev does), so put it there.
// Without a database it points at a port nothing listens on; those tests are skipped.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = hasDatabase
  ? connectorUrl
  : "postgres://nobody:none@127.0.0.1:9/none";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_RETAILER = hasRetailer
  ? retailerConnectorUrl
  : "postgres://nobody:none@127.0.0.1:9/none";

// The Workers runtime (workerd, via Miniflare) for the unit and integration
// projects, using the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`,
// so every binding (KV, D1, Durable Objects, Queues, Workflows, Hyperdrive) is real.
const workersRuntime = () =>
  cloudflareTest(async () => ({
    wrangler: { configPath: "./wrangler.jsonc" },
    // No remote bindings: the AI binding would otherwise make every test run
    // sign in to Cloudflare. The tests embed with the offline stand-in
    // (EMBEDDINGS below), so they need no network and no account, as in CI.
    remoteBindings: false,
    miniflare: {
      bindings: {
        // A fixed test-only secret, so the tests don't depend on .dev.vars.
        BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
        // Seals confirmations (src/confirm/confirmation.ts). Test-only, like the one above.
        CONFIRMATION_KEY: "test-only-confirmation-key-not-used-anywhere-else-0123",
        // Step 20: fake Stripe test-mode values. The tests never reach Stripe:
        // they mock fetch to api.stripe.com and sign webhook events with this secret.
        STRIPE_SECRET_KEY: "sk_test_only_not_a_real_key_0123456789",
        STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_a_real_secret_0123456789",
        // Tests talk to http://localhost:8787, not the deployed URL in wrangler.jsonc.
        BETTER_AUTH_URL: "http://localhost:8787",
        // The offline stand-in embedder (src/embeddings/test-embedder.ts): no
        // network, no Cloudflare account, the same vectors on every run.
        EMBEDDINGS: "test",
        TEST_OWNER_DATABASE_URL: hasDatabase ? ownerUrl : "",
        TEST_RETAILER_OWNER_DATABASE_URL: hasDatabase && hasRetailer ? retailerOwnerUrl : "",
        // The auth schema, read here in Node and applied in tests/setup.ts.
        TEST_MIGRATIONS: await readD1Migrations("./migrations"),
      },
    },
  }));

// Three projects, one per layer of the test plan (step 17). Run one with
// npm run test:unit, test:integration or test:widgets; npm test runs all three.
export default defineConfig({
  // The Workers runtime is set at the top, and the unit and integration
  // projects inherit it (extends: true), so the plugin's module settings (the
  // workerd export conditions that let pg open sockets) apply to them as they
  // would to a single project. The widgets project has its own config file.
  plugins: [workersRuntime()],
  test: {
    projects: [
      {
        // UNIT: one function, class or Durable Object at a time, in the Workers
        // runtime, with no MCP request and no Neon. Seconds, and no .env needed.
        extends: true,
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          setupFiles: ["./tests/setup.ts"],
        },
      },
      {
        // INTEGRATION: the Worker called the way a client calls it, over MCP
        // (POST /mcp with a signed-in user's token), through the real
        // middleware, row-level security, queues, Workflow, Tasks and Events,
        // against the step-18-dev Neon branch (.env). Includes the cross-tenant suite.
        extends: true,
        test: {
          name: "integration",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/unit/**"],
          setupFiles: ["./tests/setup.ts"],
          // Locally there is no Hyperdrive pool: every tool call opens a fresh
          // TCP + TLS connection to Neon and logs in (over a second from far away),
          // and each query is a full round trip. A test making several tool calls
          // needs more than Vitest's 5-second default. Deployed, Hyperdrive keeps
          // warm connections next to the database, so the same calls are far faster.
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      // WIDGETS: the React widgets in a simulated browser. Its own config file
      // (widgets/vitest.config.ts), so it doesn't inherit the Workers runtime.
      "./widgets/vitest.config.ts",
    ],
  },
});
