// Structured logs (step 17): every log line this Worker writes is ONE JSON
// object, so Workers Logs indexes each field and you can filter on it
// (tool = "invite_member", errorType = "storage_unavailable", requestId = ...)
// instead of searching text. See OBSERVABILITY.md for the queries.
//
// Logs are read by people and tools outside any one company, so this module
// is also the last guard against leaking: before anything is written, every
// field goes through redact(), which
//   - replaces the value of any field whose NAME looks secret (token,
//     password, secret, key, cookie, authorization, connection string...)
//   - masks email addresses inside any string (b***@example.com)
//   - masks bearer tokens, Anthropic keys and connection URLs inside strings
//   - cuts long strings and deep or large objects down to size.
// Callers should still log IDs, counts and outcomes, never rows or arguments:
// redact() catches mistakes, it is not a licence to log everything.

export type Level = "debug" | "info" | "warn" | "error";
export type Fields = Record<string, unknown>;

// "password", not "pass": a field like "passages" is not a secret.
const SECRET_NAME = /passw(or)?d|^pass$|secret|token|authori[sz]ation|cookie|api[-_]?key|private[-_]?key|signature|credential|connection[-_]?string|database[-_]?url|^dsn$/i;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const ANTHROPIC_KEY = /\bsk-ant-[A-Za-z0-9_-]+/g;
const CONNECTION_URL = /\b(postgres(ql)?|mysql|redis|mongodb(\+srv)?):\/\/[^\s"']+/gi;
const MAX_STRING = 500;
const MAX_KEYS = 40;
const MAX_ITEMS = 20;
const MAX_DEPTH = 4;

/** A string with emails, bearer tokens, API keys and connection URLs masked, and cut to MAX_STRING characters. */
export function maskText(text: string): string {
  const masked = text
    .replace(BEARER, "$1 [redacted]")
    .replace(ANTHROPIC_KEY, "sk-ant-[redacted]")
    .replace(CONNECTION_URL, "$1://[redacted]")
    .replace(EMAIL, "$1***@$2");
  return masked.length > MAX_STRING ? `${masked.slice(0, MAX_STRING)}…(${masked.length} chars)` : masked;
}

/** A copy of a value that is safe to log: see the rules at the top of this file. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return maskText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: maskText(value.message) };
  if (depth >= MAX_DEPTH) return "[too deep]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => redact(item, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `…(${value.length} items)`] : items;
  }
  if (typeof value === "object") {
    const out: Fields = {};
    for (const [key, field] of Object.entries(value).slice(0, MAX_KEYS)) {
      out[key] = SECRET_NAME.test(key) && (typeof field === "string" || (typeof field === "object" && field !== null)) ? "[redacted]" : redact(field, depth + 1);
    }
    return out;
  }
  return `[${typeof value}]`; // functions, symbols
}

/**
 * Writes one structured log line: { level, message, ...fields }, redacted.
 * Passing ONE object to console.log is what makes Workers Logs index its
 * fields; `wrangler tail` prints it as JSON too.
 */
export function logEvent(level: Level, message: string, fields: Fields = {}): void {
  const line = { level, message, ...(redact(fields) as Fields) };
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else if (level === "debug") console.debug(line);
  else console.log(line);
}

/** Shorthands, so a call site reads like the console call it replaced. */
export const log = {
  debug: (message: string, fields?: Fields) => logEvent("debug", message, fields),
  info: (message: string, fields?: Fields) => logEvent("info", message, fields),
  warn: (message: string, fields?: Fields) => logEvent("warn", message, fields),
  error: (message: string, fields?: Fields) => logEvent("error", message, fields),
};
