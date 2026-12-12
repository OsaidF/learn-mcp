// What npm run evals:setup and npm run evals share: where the eval settings
// live, and how to sign in to the DEPLOYED server the way Claude or ChatGPT
// does (register a client, sign in, pick the company, allow, swap the code for
// an access token), so the eval acts as a real user with a real token.
//
// The eval accounts' passwords are made by evals:setup and kept in .env.evals,
// which Git ignores (.env.*). They are test accounts on your own staging
// server, never anyone's real password.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const EVALS_ENV = ".env.evals";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const SCOPES = "openid offline_access inventory:read inventory:write company:admin";

export type EvalSettings = {
  EVAL_SERVER_URL: string;
  EVAL_ORG_ID: string;
  EVAL_MANAGER_EMAIL: string;
  EVAL_MANAGER_PASSWORD: string;
  EVAL_STAFF_EMAIL: string;
  EVAL_STAFF_PASSWORD: string;
};
export type Account = { email: string; password: string };

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Reads a KEY=value file, or {} if it isn't there. */
export function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? (parseEnv(readFileSync(path, "utf8")) as Record<string, string>) : {};
}

export function readEvalSettings(): EvalSettings {
  // From .env.evals on your machine; in CI (step 18), from the environment,
  // where the pipeline puts the staging eval accounts from GitHub secrets.
  const fromFile = readEnvFile(EVALS_ENV);
  const values: Record<string, string> = { ...fromFile };
  for (const key of ["EVAL_SERVER_URL", "EVAL_ORG_ID", "EVAL_MANAGER_EMAIL", "EVAL_MANAGER_PASSWORD", "EVAL_STAFF_EMAIL", "EVAL_STAFF_PASSWORD"]) {
    if (!values[key] && process.env[key]) values[key] = process.env[key]!;
  }
  const keys: (keyof EvalSettings)[] = [
    "EVAL_SERVER_URL",
    "EVAL_ORG_ID",
    "EVAL_MANAGER_EMAIL",
    "EVAL_MANAGER_PASSWORD",
    "EVAL_STAFF_EMAIL",
    "EVAL_STAFF_PASSWORD",
  ];
  const missing = keys.filter((key) => !values[key]);
  if (missing.length > 0) fail(`${EVALS_ENV} is missing ${missing.join(", ")}. Run npm run evals:setup first.`);
  return values as EvalSettings;
}

export function writeEvalSettings(settings: EvalSettings): void {
  const lines = [
    "# Made by npm run evals:setup. Test accounts on your staging server only. Never commit this file.",
    ...Object.entries(settings).map(([key, value]) => `${key}=${value}`),
  ];
  writeFileSync(EVALS_ENV, lines.join("\n") + "\n", { mode: 0o600 });
}

/** The deployed Worker's URL: EVAL_SERVER_URL if set, else BETTER_AUTH_URL from wrangler.jsonc. */
export function serverUrl(): string {
  const fromEnv = process.env.EVAL_SERVER_URL ?? readEnvFile(EVALS_ENV).EVAL_SERVER_URL;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  const match = /"BETTER_AUTH_URL":\s*"([^"]+)"/.exec(readFileSync("wrangler.jsonc", "utf8"));
  if (!match?.[1]) fail("No server URL: set EVAL_SERVER_URL or BETTER_AUTH_URL in wrangler.jsonc.");
  return match[1].replace(/\/$/, "");
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** One HTTP call to the server, never following redirects (the flow reads them). */
async function call(base: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${path}`, { redirect: "manual", ...init });
}

async function expectOk(response: Response, step: string): Promise<Response> {
  if (response.status >= 300) fail(`${step} failed: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response;
}

/** Creates an account by email and password. Its personal company is made by the server's sign-up hook. */
export async function signUp(base: string, name: string, account: Account): Promise<void> {
  await expectOk(
    await call(base, "/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: base },
      body: JSON.stringify({ name, ...account }),
    }),
    `sign-up for ${account.email}`,
  );
}

/**
 * An access token for this account in this company, by the same steps a person
 * takes when they connect Claude: sign in, pick the company if they have more
 * than one, allow, and swap the code for a token (with PKCE).
 */
export async function accessToken(base: string, account: Account, orgId: string): Promise<string> {
  const registered = await expectOk(
    await call(base, "/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Stockroom evals", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
    }),
    "client registration",
  );
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const resource = `${base}/mcp`;

  const authorize = await call(
    base,
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      scope: SCOPES,
      state: "evals",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
    })}`,
  );
  // A browser gets a 302 to the sign-in page; a client that doesn't ask for HTML gets {redirect, url} as JSON.
  const location = authorize.headers.get("location") ?? ((await authorize.json()) as { url?: string }).url;
  if (!location) fail(`authorize answered HTTP ${authorize.status} with nowhere to go.`);
  const signInPage = new URL(location, base);

  const signedIn = await expectOk(
    await call(base, "/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: base },
      body: JSON.stringify({ ...account, oauth_query: signInPage.search.slice(1) }),
    }),
    `sign-in for ${account.email}`,
  );
  let cookie = cookieFrom(signedIn);
  let next = new URL(((await signedIn.json()) as { url: string }).url, base);

  // More than one company: choose the eval company, as on the /select-company page.
  if (next.pathname === "/select-company") {
    const oauthQuery = next.search.slice(1);
    const active = await expectOk(
      await call(base, "/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, cookie },
        body: JSON.stringify({ organizationId: orgId, oauth_query: oauthQuery }),
      }),
      "choosing the eval company",
    );
    cookie = cookieFrom(active) || cookie;
    const resumed = await expectOk(
      await call(base, "/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
      }),
      "continuing after choosing the company",
    );
    next = new URL(((await resumed.json()) as { url: string }).url, base);
  }

  const allowed = await expectOk(
    await call(base, "/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, cookie },
      body: JSON.stringify({ accept: true, oauth_query: next.search.slice(1) }),
    }),
    "consent",
  );
  const code = new URL(((await allowed.json()) as { url: string }).url).searchParams.get("code");
  if (!code) fail("The consent step returned no authorization code.");

  const token = await expectOk(
    await call(base, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier, resource }),
    }),
    "token exchange",
  );
  const { access_token: accessTokenValue } = (await token.json()) as { access_token: string };
  return accessTokenValue;
}

/** One JSON-RPC call to /mcp with a token (for tools/list and whoami). */
export async function mcp<T>(base: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const raw = await response.text();
  if (response.status !== 200) fail(`${method} failed: HTTP ${response.status} ${raw.slice(0, 300)}`);
  const data = raw.includes("data: ") ? raw.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : raw;
  const parsed = JSON.parse(data) as { result?: T; error?: { message: string } };
  if (!parsed.result) fail(`${method} failed: ${parsed.error?.message ?? "no result"}`);
  return parsed.result;
}
