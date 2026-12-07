import { z } from "zod";
import type { Position } from "../db/orders";

// The cursor list_orders hands back for "the next page". To the model it is
// an opaque string to pass back unchanged. Inside: where the last page ended,
// and a fingerprint of the filters it was made for.
//
// It is not secret and not signed, because it grants nothing. It only says
// "orders older than this one", and every query is still limited to the
// caller's company by its WHERE clause and by row-level security. A cursor
// copied from another company's session just starts this company's list at
// that date.
//
// The fingerprint catches a cursor reused with different filters (a new
// customer, another period), which would otherwise skip orders silently.

const CursorData = z.object({
  v: z.literal(1),
  d: z.iso.date(),
  k: z.string().regex(/^\d{1,19}$/),
  f: z.string(),
});

export async function encodeCursor(position: Position, filters: unknown): Promise<string> {
  const data: z.infer<typeof CursorData> = { v: 1, d: position.date, k: position.orderKey, f: await fingerprint(filters) };
  return toBase64Url(JSON.stringify(data));
}

export type DecodedCursor = { ok: true; position: Position } | { ok: false; reason: "unreadable" | "other_filters" };

export async function decodeCursor(cursor: string, filters: unknown): Promise<DecodedCursor> {
  let data: z.infer<typeof CursorData>;
  try {
    data = CursorData.parse(JSON.parse(fromBase64Url(cursor)));
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (data.f !== (await fingerprint(filters))) return { ok: false, reason: "other_filters" };
  return { ok: true, position: { date: data.d, orderKey: data.k } };
}

/** First 8 bytes of SHA-256 over the filters, as hex: short, and the same for the same filters. */
async function fingerprint(filters: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(filters)));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
}
