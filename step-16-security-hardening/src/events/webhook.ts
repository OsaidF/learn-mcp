// Webhook delivery for the Events extension, signed the Standard Webhooks way
// (https://www.standardwebhooks.com/), as the spec requires:
//
//   webhook-id:        the message ID (an event's eventId; reused on retries)
//   webhook-timestamp: Unix seconds, fresh on every attempt
//   webhook-signature: "v1," + base64(HMAC-SHA256(key, id + "." + timestamp + "." + body))
//   X-MCP-Subscription-Id: which subscription it is for
//
// The key is the subscriber's own secret ("whsec_" + base64 of 24 to 64 random
// bytes), sent by the client when it subscribes. Each subscriber can check
// that a delivery really came from this server and wasn't changed or replayed.
//
// Plain crypto.subtle: no library, and nothing here keeps state.

const SECRET_PREFIX = "whsec_";

/** The key bytes in a "whsec_..." secret, or null if it isn't a valid one (base64 of 24 to 64 bytes). */
export function parseSecret(secret: string): Uint8Array | null {
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

function base64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

/** The webhook-signature header value for one message. */
export async function signature(key: Uint8Array, messageId: string, timestamp: number, body: string): Promise<string> {
  const hmacKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(`${messageId}.${timestamp}.${body}`));
  return `v1,${base64(signed)}`;
}

/** All the headers of one signed delivery. Call again for every attempt: the timestamp must be fresh. */
export async function signedHeaders(
  secret: string,
  messageId: string,
  subscriptionId: string,
  body: string,
  now = Date.now(),
): Promise<Record<string, string>> {
  const key = parseSecret(secret);
  if (!key) throw new Error("A stored webhook secret is not valid."); // checked when subscribing, so a bug if seen
  const timestamp = Math.floor(now / 1000);
  return {
    "Content-Type": "application/json",
    "webhook-id": messageId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": await signature(key, messageId, timestamp, body),
    "X-MCP-Subscription-Id": subscriptionId,
  };
}

// --- where the server may send ------------------------------------------------

/**
 * What's wrong with a callback URL, or null if the server may POST to it.
 *
 * A webhook makes this server send requests to an address a client chose,
 * which an attacker could point at something internal (server-side request
 * forgery, SSRF). So: https only, a public host name (no IP addresses,
 * localhost or internal names), the default port, no user:password, and
 * redirects are never followed when sending (post() below). Cloudflare's
 * network also can't reach private addresses from a Worker, which is a second
 * guard behind this one, not a replacement for it.
 */
export function callbackUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "delivery.url is not a URL.";
  }
  if (raw.length > 2048) return "delivery.url is longer than 2048 characters.";
  if (url.protocol !== "https:") return "delivery.url must use https.";
  if (url.username || url.password) return "delivery.url must not contain a user name or password.";
  if (url.port !== "" && url.port !== "443") return "delivery.url must use the default https port (443).";
  const host = url.hostname.toLowerCase();
  // An IPv6 literal ([::1]) or an IPv4 address: refused, private or not, so no
  // range check can be got wrong. Webhook receivers have host names.
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || /^0x/i.test(host)) return "delivery.url must use a host name, not an IP address.";
  if (!host.includes(".")) return "delivery.url must use a public host name.";
  if (host === "localhost" || /\.(localhost|local|internal|intranet|lan|home|corp|test|invalid|example)$/.test(host)) {
    return "delivery.url must use a public host name.";
  }
  return null;
}

// --- sending -------------------------------------------------------------------

export type PostOutcome =
  | { kind: "delivered" }
  /** 410 Gone: the receiver says the subscription is over. Delete it. */
  | { kind: "gone" }
  /** 413: the receiver will never take this message. Drop it, keep the subscription. */
  | { kind: "rejected"; status: number }
  /** Anything else: a network error, a timeout, a redirect, a 5xx or another 4xx. Try again later. */
  | { kind: "retry"; reason: string };

/** POSTs one signed message. Never follows redirects (a redirect could point anywhere). */
export async function post(url: string, headers: Record<string, string>, body: string, timeoutMs = 10_000): Promise<PostOutcome> {
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { kind: "retry", reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network" };
  }
  // The body is not needed; release the connection.
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return { kind: "delivered" };
  if (response.status === 410) return { kind: "gone" };
  if (response.status === 413) return { kind: "rejected", status: 413 };
  return { kind: "retry", reason: `status ${response.status}` };
}

/**
 * The spec's callback check, before a subscription is stored: a signed
 * {"type":"verification","challenge":...} POST, which the receiver must
 * answer with 2xx and {"challenge": the same value}. Proves the URL belongs
 * to whoever holds the secret, so nobody can point events at someone else's
 * endpoint.
 */
export async function verifyCallback(
  url: string,
  secret: string,
  subscriptionId: string,
): Promise<{ ok: true } | { ok: false; reason: "challenge_failed" | "timeout" | "connection_failed" | "bad_status" }> {
  const challenge = crypto.randomUUID();
  const body = JSON.stringify({ type: "verification", challenge });
  const headers = await signedHeaders(secret, `msg_${crypto.randomUUID()}`, subscriptionId, body);
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(5_000) });
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_failed" };
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "bad_status" };
  }
  let answer: unknown;
  try {
    // At most a small JSON object is expected; a huge body is a failed check.
    const text = await response.text();
    answer = text.length <= 4096 ? JSON.parse(text) : null;
  } catch {
    answer = null;
  }
  const echoed = typeof answer === "object" && answer !== null ? (answer as { challenge?: unknown }).challenge : undefined;
  return typeof echoed === "string" && timingSafeEqual(echoed, challenge) ? { ok: true } : { ok: false, reason: "challenge_failed" };
}

/** Compares two strings in time that doesn't depend on where they differ. */
function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i]! ^ right[i]!;
  return difference === 0;
}
