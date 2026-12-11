import { z } from "zod";

// Plain-text rules for free text a tool stores or searches with (step 16).
// Imports nothing but zod, so the widgets can use the same schemas.
//
// No control characters, and none of the invisible characters that can hide
// or reorder text on screen (zero-width spaces, bidirectional overrides, word
// joiners, BOM). Hidden text is the classic way to smuggle an instruction past
// a person who reads the screen while the model reads every character.
// These are regexes, not refinements, so the model sees them in the JSON
// Schema as `pattern`.

// Written as regex escapes (\\u...), so the JSON Schema pattern stays readable.
const INVISIBLE = "\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF";
/** Characters one line of text may not contain: every control character (line breaks and tabs too), and the invisible ones. */
export const HIDDEN_CHARS = `\\u0000-\\u001F\\u007F-\\u009F${INVISIBLE}`;
/** The same, but line breaks and tabs are allowed: for multi-line text such as a policy document. */
const HIDDEN_CHARS_MULTILINE = `\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F${INVISIBLE}`;

export const SINGLE_LINE = new RegExp(`^[^${HIDDEN_CHARS}]*$`, "u");
export const MULTI_LINE = new RegExp(`^[^${HIDDEN_CHARS_MULTILINE}]*$`, "u");

export const SINGLE_LINE_MESSAGE = "Use one line of plain text: no line breaks, tabs, control or invisible characters.";
export const MULTI_LINE_MESSAGE = "Use plain text: no control or invisible characters (such as zero-width or right-to-left marks).";

/** One line of plain text, trimmed, between min and max characters. */
export function plainLine(min: number, max: number) {
  return z.string().trim().min(min).max(max).regex(SINGLE_LINE, SINGLE_LINE_MESSAGE);
}

/** An opaque cursor this server made: base64url only. */
export const CursorText = z.string().max(500).regex(/^[A-Za-z0-9_-]+$/, "Pass the cursor exactly as it was returned.");
