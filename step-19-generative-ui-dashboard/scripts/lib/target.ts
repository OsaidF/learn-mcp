// Which environment's auth D1 a script talks to (step 18, ENVIRONMENTS.md).
//
// Each env file names it: .env (dev) and .env.staging say
// learn-mcp-step-18-staging-auth, .env.production says learn-mcp-step-18-auth,
// and WRANGLER_ENV says which wrangler.jsonc environment to read it from.
// With neither set, a script falls back to STAGING, never to production, so
// touching real data always takes an explicit npm run <script>:production.
export const AUTH_DB = process.env.AUTH_DB_NAME || "learn-mcp-step-18-staging-auth";
const wranglerEnv = process.env.WRANGLER_ENV || (process.env.AUTH_DB_NAME ? "" : "staging");

/** The --env arguments for wrangler: none for dev (the top level of wrangler.jsonc). */
export const WRANGLER_ENV_ARGS: string[] = wranglerEnv ? ["--env", wranglerEnv] : [];

/** "production", "staging" or "dev", for messages. */
export const ENVIRONMENT = wranglerEnv || "dev";
