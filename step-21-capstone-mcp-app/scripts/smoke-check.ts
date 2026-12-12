// A deployed server's smoke check (step 18): run right after each deploy, by
// the CI pipeline and by hand.
//
//   node scripts/smoke-check.ts https://learn-mcp-step-21-staging.<subdomain>.workers.dev
//
// It checks the three things every client needs before it can call a tool:
// 1. /mcp answers 401 with a WWW-Authenticate pointer (the Worker is up and
//    protected, and nothing is served without a token);
// 2. the protected-resource document names THIS URL's /mcp, so tokens are
//    issued for this environment and no other (BETTER_AUTH_URL is right);
// 3. the authorization server's metadata is served (Better Auth and its D1 work).
// No sign-in, no data: it is safe against production. A fresh deploy can take
// a few seconds to reach every location, so each check retries briefly.

// No imports, so say it is an ES module (for the top-level await below).
export {};

const base = process.argv[2]?.replace(/\/$/, "");
if (!base || !/^https:\/\/[a-z0-9.-]+$/.test(base)) {
  console.error("Usage: node scripts/smoke-check.ts https://<worker>.<subdomain>.workers.dev");
  process.exit(1);
}

async function check(name: string, run: () => Promise<string | undefined>): Promise<boolean> {
  let problem: string | undefined = "not run";
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      problem = await run();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (!problem) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  console.log(`${problem ? "FAIL" : "ok  "}  ${name}${problem ? `: ${problem}` : ""}`);
  return !problem;
}

const results = [
  await check("/mcp refuses a call with no token (401 + WWW-Authenticate)", async () => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    if (response.status !== 401) return `status ${response.status}`;
    if (!response.headers.get("www-authenticate")) return "no WWW-Authenticate header";
  }),
  await check("the protected-resource document names this server's /mcp", async () => {
    const response = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    if (!response.ok) return `status ${response.status}`;
    const body = (await response.json()) as { resource?: string };
    if (body.resource !== `${base}/mcp`) return `resource is ${body.resource}, expected ${base}/mcp (check BETTER_AUTH_URL)`;
  }),
  await check("the authorization server's metadata is served", async () => {
    const response = await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`);
    if (!response.ok) return `status ${response.status}`;
  }),
];

if (results.includes(false)) {
  console.error(`Smoke check failed for ${base}. Roll back with: npx wrangler rollback --env <staging|production>`);
  process.exit(1);
}
console.log(`Smoke check passed for ${base}.`);
