import type { App } from "@modelcontextprotocol/ext-apps/react";

// Putting a request into the chat AS THE USER (app.sendMessage), for actions
// the model should handle: approving or cancelling an order (which ask the
// user to confirm), opening one product or order.
//
// The text the widget writes is the user's voice, so it holds only fixed words
// and identifiers in a checked format (a SKU, a PO number), never stored text
// such as a product or supplier name: those are data typed by other people,
// and in a user message they would carry the user's authority (step 16).

export const SKU_FORMAT = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
export const PO_FORMAT = /^PO-\d{1,9}$/;

/** Sends the sentence if every identifier in it has its checked format; returns whether it was sent. */
export function askInChat(app: App | null, text: string, identifiers: { value: string; format: RegExp }[] = []): boolean {
  if (!app) return false;
  if (!identifiers.every(({ value, format }) => format.test(value))) return false;
  void app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  return true;
}
