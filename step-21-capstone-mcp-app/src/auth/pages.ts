import { type Auth, listMemberships } from "./auth";

// The three pages a person sees while Claude or ChatGPT connects:
//   /sign-in         sign in, or create an account (first visit)
//   /select-company  only if they belong to more than one company
//   /consent         approve this app's access
// and one they reach from an invitation link (invite_member):
//   /invite          join a company
//
// /oauth2/authorize redirects to each page with a *signed* copy of the
// authorization request in the query string. Each page sends that signed query
// back to Better Auth (as oauth_query), which checks the signature and carries
// on with the flow. The pages are plain HTML with a few lines of script: no
// framework, nothing to bundle. React arrives with widgets in step 9.

const SIGNED_PARAM_NAMES = "ba_param";

/** The page's response, with headers that keep it from being framed or cached. */
function page(title: string, body: string, nonce: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom Inventory</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .8rem 0 .2rem; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; } .error { color: #b42318; min-height: 1.2rem; }
  .choice { display: block; width: 100%; text-align: left; }
  code { background: #f2f4f6; padding: 0 .25rem; }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only our own inline script (by nonce) may run; no other site may frame
      // these pages, so nobody can trick a click on "Allow" (clickjacking).
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      // Browsers must treat the page as the HTML it says it is.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Shared browser script: keeps only the signed part of the query (the same
// rule as Better Auth's own client), posts JSON, and follows the redirect URL
// Better Auth returns.
const CLIENT_SCRIPT = `
function signedQuery() {
  const params = new URLSearchParams(location.search);
  const names = new Set(params.getAll("${SIGNED_PARAM_NAMES}"));
  if (!params.has("sig") || names.size === 0) return undefined;
  const kept = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "${SIGNED_PARAM_NAMES}" || names.has(key)) kept.append(key, value);
  }
  return kept.toString();
}
async function post(path, body) {
  const response = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ ...body, oauth_query: signedQuery() }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
  return data;
}
function follow(data) {
  if (data && data.url) location.assign(data.url);
}
function showError(error) {
  document.getElementById("error").textContent = error.message;
}
`;

/**
 * The sign-in / create-account form and its script, shared by /sign-in (part
 * of connecting an app) and /invite (accepting an invitation). `afterSignIn`
 * is the script to run with Better Auth's answer in `data`.
 */
function signInForm(nonce: string, afterSignIn: string, email = ""): string {
  return `<form id="form">
  <label for="name" id="name-label" hidden>Your name</label>
  <input id="name" name="name" autocomplete="name" maxlength="80" hidden>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required maxlength="254" value="${escapeHtml(email)}">
  <label for="password">Password (12 characters or more)</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128">
  <p class="error" id="error" role="alert"></p>
  <button type="submit" id="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>
<script nonce="${nonce}">${CLIENT_SCRIPT}
let creating = false;
document.getElementById("toggle").addEventListener("click", (event) => {
  event.preventDefault();
  creating = !creating;
  for (const id of ["name", "name-label"]) document.getElementById(id).hidden = !creating;
  document.getElementById("name").required = creating;
  document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
  document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
  event.target.textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
});
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const email = form.get("email"), password = form.get("password");
  try {
    const data = creating
      ? await post("/sign-up/email", { name: form.get("name"), email, password })
      : await post("/sign-in/email", { email, password });
    ${afterSignIn}
  } catch (error) { showError(error); }
});
</script>`;
}

export function signInPage(nonce: string): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom Inventory</h1>
<p class="muted">An app (such as Claude or ChatGPT) wants to connect to your company's inventory data. Sign in first.</p>
${signInForm(nonce, "follow(data);")}`,
    nonce,
  );
}

/**
 * /invite?id=<invitation>: where an invited person joins a company. The link
 * comes from invite_member, and the owner sends it to them privately.
 *
 * Accepting goes through Better Auth's own accept-invitation endpoint, which
 * needs the invitee signed in here (a session cookie) and checks that their
 * email is the invited one and that the invitation is still pending and in
 * date. The link itself is the secret: this server doesn't verify email
 * addresses, so the email match alone would let anyone who signs up with the
 * invitee's address join. Without the link, they can't.
 */
export async function invitePage(auth: Auth, db: D1Database, request: Request, nonce: string): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  const invitation = /^[A-Za-z0-9_-]{1,64}$/.test(id)
    ? await db
        .prepare(
          `select i.email, i.role, i.status, i.expiresAt, o.name as companyName
             from invitation i join organization o on o.id = i.organizationId
            where i.id = ?`,
        )
        .bind(id)
        .first<{ email: string; role: string; status: string; expiresAt: string | number; companyName: string }>()
    : null;
  // One answer for unknown, used, cancelled and expired links: none says more than the others.
  if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt) <= new Date()) {
    return page(
      "Invitation not valid",
      `<h1>This invitation link isn't valid</h1><p>It may have expired, been used or been cancelled. Ask the company's owner for a new one.</p>`,
      nonce,
      404,
    );
  }

  const company = escapeHtml(invitation.companyName);
  const invited = escapeHtml(invitation.email);
  const role = escapeHtml(invitation.role);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session) {
    return page(
      "Join a company",
      `<h1>Join ${company}</h1>
<p>You're invited as <strong>${role}</strong>. Sign in, or create an account, with <strong>${invited}</strong>.</p>
${signInForm(nonce, "location.reload();", invitation.email)}`,
      nonce,
    );
  }

  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    return page(
      "Wrong account",
      `<h1>This invitation is for another account</h1>
<p>You're signed in as <strong>${escapeHtml(session.user.email)}</strong>, but the invitation is for <strong>${invited}</strong>.</p>
<button id="out">Sign out and use ${invited}</button>
<p class="error" id="error" role="alert"></p>
<script nonce="${nonce}">${CLIENT_SCRIPT}
document.getElementById("out").addEventListener("click", async () => {
  try { await post("/sign-out", {}); location.reload(); } catch (error) { showError(error); }
});
</script>`,
      nonce,
    );
  }

  return page(
    "Join a company",
    `<h1>Join ${company}?</h1>
<p>You're invited as <strong>${role}</strong>, signed in as <strong>${invited}</strong>.</p>
<button id="accept">Join ${company}</button>
<p class="error" id="error" role="alert"></p>
<div id="done" hidden>
  <h2>You're in.</h2>
  <p>To use ${company} in Claude or ChatGPT, connect this app again (or disconnect and reconnect it) and choose <strong>${company}</strong> when you sign in. A connection always works in one company.</p>
</div>
<script nonce="${nonce}">${CLIENT_SCRIPT}
document.getElementById("accept").addEventListener("click", async () => {
  try {
    await post("/organization/accept-invitation", { invitationId: ${JSON.stringify(id)} });
    document.getElementById("accept").hidden = true;
    document.getElementById("done").hidden = false;
  } catch (error) { showError(error); }
});
</script>`,
    nonce,
  );
}

export async function selectCompanyPage(auth: Auth, db: D1Database, request: Request, nonce: string): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return page("Sign in first", `<h1>Sign in first</h1><p>Start again from the app you were connecting.</p>`, nonce, 401);
  const memberships = await listMemberships(db, session.user.id);
  const buttons = memberships
    .map(
      (m) =>
        `<button class="choice" data-org="${escapeHtml(m.organizationId)}">${escapeHtml(m.organizationName)} <span class="muted">(${escapeHtml(m.role)})</span></button>`,
    )
    .join("\n");
  return page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">The app will see only this company's data. To use another company, connect again.</p>
${buttons || "<p>You don't belong to any company yet. Ask a company's owner to invite you.</p>"}
<p class="error" id="error" role="alert"></p>
<script nonce="${nonce}">${CLIENT_SCRIPT}
for (const button of document.querySelectorAll("[data-org]")) {
  button.addEventListener("click", async () => {
    try {
      await post("/organization/set-active", { organizationId: button.dataset.org });
      follow(await post("/oauth2/continue", { postLogin: true }));
    } catch (error) { showError(error); }
  });
}
</script>`,
    nonce,
  );
}

export async function consentPage(auth: Auth, db: D1Database, request: Request, nonce: string): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return page("Sign in first", `<h1>Sign in first</h1><p>Start again from the app you were connecting.</p>`, nonce, 401);

  const query = new URL(request.url).searchParams;
  const clientId = query.get("client_id") ?? "";
  const redirectUri = query.get("redirect_uri") ?? "";
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);

  // The app's name comes from its registration or its metadata document. It is
  // the app's own claim, so we also show where the sign-in result will be sent
  // (the redirect host), which the MCP spec asks consent screens to show.
  let clientName = clientId;
  try {
    const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers });
    if (client.client_name) clientName = client.client_name;
  } catch {
    // Unknown client: Better Auth refuses the consent anyway; show the ID.
  }
  let redirectHost = "an unknown address";
  try {
    redirectHost = new URL(redirectUri).host;
  } catch {}

  // How much the name can be trusted. With CIMD the client ID is an HTTPS URL
  // on the app's own domain, and we fetched its metadata from there, so that
  // domain is verified. With open registration (DCR) anyone can register any
  // name, including "Claude", so say plainly that it is unverified.
  let identity: string;
  if (clientId.startsWith("https://")) {
    identity = `Verified: this app's details come from <strong>${escapeHtml(new URL(clientId).host)}</strong>.`;
  } else {
    identity =
      "<strong>Unverified name:</strong> the app chose this name itself when it registered. " +
      "Check the address below before you allow it.";
  }

  // Step 16 (SECURITY.md R7): a redirect back to this computer (localhost)
  // can be claimed by ANY program running on it, so the app's name proves
  // even less. Say so, in words a person will notice.
  const loopbackWarning = isLoopbackRedirect(redirectUri)
    ? `<p class="error" role="alert"><strong>Check this one:</strong> this app sends you back to a program on your own computer (<code>${escapeHtml(redirectHost)}</code>). ` +
      `Any program on this computer could call itself ${escapeHtml(clientName)}. Only allow it if you started this app yourself just now.</p>`
    : "";

  const memberships = await listMemberships(db, session.user.id);
  const company = memberships.find((m) => m.organizationId === session.session.activeOrganizationId);

  const scopeText: Record<string, string> = {
    openid: "Know who you are (your account ID)",
    profile: "See your name",
    email: "See your email address",
    offline_access: "Stay connected until you disconnect it",
    // The /mcp scopes (src/auth/scopes.ts): what the app may do with the company's data.
    "inventory:read": "Read your company's inventory: products, stock, suppliers, purchase orders and alerts",
    "inventory:write": "Record stock changes and create or change purchase orders, products and suppliers, as you",
    "company:admin": "Run the company as you, if you are an admin: members, settings, policies, imports and report approval",
  };
  const scopeList = scopes.map((s) => `<li>${escapeHtml(scopeText[s] ?? s)}</li>`).join("");

  return page(
    "Allow access",
    `<h1>Allow ${escapeHtml(clientName)} to use your Stockroom Inventory data?</h1>
<p class="muted">${identity}</p>
<p>Signed in as <strong>${escapeHtml(session.user.email)}</strong>${company ? ` for <strong>${escapeHtml(company.organizationName)}</strong>` : ""}.</p>
<p>It will be able to:</p>
<ul>${scopeList}</ul>
<p class="muted">After you choose, you'll be sent back to <code>${escapeHtml(redirectHost)}</code>. Only allow apps you trust.</p>
${loopbackWarning}
<p class="error" id="error" role="alert"></p>
<button id="allow">Allow</button> <button id="deny">Deny</button>
<script nonce="${nonce}">${CLIENT_SCRIPT}
for (const [id, accept] of [["allow", true], ["deny", false]]) {
  document.getElementById(id).addEventListener("click", async () => {
    try { follow(await post("/oauth2/consent", { accept })); } catch (error) { showError(error); }
  });
}
</script>`,
    nonce,
  );
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Does this redirect go back to the user's own computer (a loopback address)?
 * Native and command-line MCP clients use these, and so can any other program
 * on the machine (RFC 8252 section 8.6), so the consent page warns about them.
 */
export function isLoopbackRedirect(redirectUri: string): boolean {
  let host: string;
  try {
    host = new URL(redirectUri).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}
