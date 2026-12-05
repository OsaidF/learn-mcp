import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// With Client ID Metadata Documents (CIMD), an MCP client's client_id is an
// HTTPS URL, such as ChatGPT's https://chatgpt.com/oauth/client.json. Our auth
// server fetches that URL to learn the client's name and redirect URIs. Because
// anyone can type any client_id, that fetch is a server-side request to a URL
// an attacker chose (SSRF risk). Better Auth asks the application to supply the
// transport, and its Node.js version resolves DNS once and pins the address.
//
// Workers can't pin DNS: fetch() resolves the name inside Cloudflare's network.
// What pinning protects against is reaching private or internal addresses, and
// a Worker's outbound fetch can't reach those anyway: it leaves from Cloudflare's
// edge to the public internet, never into your own network. So this transport
// keeps the checks that still matter on Workers:
// - HTTPS only, with no user name or password in the URL;
// - no IP-address hosts and no local or special-use names, so the request
//   always goes to a real public hostname;
// - redirects are refused, so a document can't bounce us somewhere else;
// - a timeout and a size cap, so a slow or huge document can't tie us up.

const TIMEOUT_MS = 5_000;
// CIMD documents are small. Better Auth caps them at 5 KB and JWKS at 64 KiB;
// we cap the transport at the larger size and let Better Auth apply its own.
const MAX_BYTES = 64 * 1024;

// Hostnames that never belong to a public client (RFC 6761, RFC 6762, RFC 8375).
const SPECIAL_USE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid", ".example", ".onion"];

export function isAllowedMetadataUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;

  const host = url.hostname.toLowerCase();
  // IPv6 literals appear in brackets; IPv4 literals are all digits and dots.
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return false;
  // A public hostname has at least one dot ("localhost", "intranet" do not).
  if (!host.includes(".")) return false;
  if (host === "localhost" || SPECIAL_USE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  return true;
}

export const workersCimdFetch: ClientMetadataResourceFetch = async (input, init) => {
  const raw = input instanceof Request ? input.url : String(input);
  if (!isAllowedMetadataUrl(raw)) {
    throw new Error("Client metadata URL must be a public https:// address.");
  }

  // Honor the caller's abort signal as well as our own timeout.
  const signals = [AbortSignal.timeout(TIMEOUT_MS)];
  if (init?.signal) signals.push(init.signal);

  const response = await fetch(raw, {
    method: init?.method ?? "GET",
    headers: init?.headers,
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });

  if (response.status >= 300 && response.status < 400) {
    // Return the redirect without following it; Better Auth rejects it.
    return new Response(null, { status: response.status, headers: response.headers });
  }

  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("Client metadata document is too large.");
  }
  const body = await readCapped(response, MAX_BYTES);
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

/**
 * Reads the body but stops as soon as it passes `limit` bytes. A server can
 * leave out Content-Length (or lie about it), so checking the header alone
 * would still let a huge document fill the Worker's memory.
 */
async function readCapped(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("Client metadata document is too large.");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
