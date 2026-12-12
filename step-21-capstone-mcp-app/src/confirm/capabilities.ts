import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

// What the client said it can do on THIS request. 2026-07-28 clients declare
// their capabilities per request, in the request's _meta envelope; a 2025-era
// client (initialize handshake) declares none here, so it gets the plain
// fallbacks. Used by the confirmations (src/confirm/confirmation.ts) and by
// change_plan, which sends the user to Stripe's page in URL mode.

const Envelope = z.looseObject({
  "io.modelcontextprotocol/clientCapabilities": z
    .looseObject({
      extensions: z.record(z.string(), z.unknown()).optional(),
      elicitation: z.looseObject({ form: z.unknown().optional(), url: z.unknown().optional() }).optional(),
    })
    .optional(),
});

function elicitationOf(ctx: ServerContext) {
  const envelope = Envelope.safeParse(ctx.mcpReq.envelope ?? {});
  return envelope.success ? envelope.data["io.modelcontextprotocol/clientCapabilities"]?.elicitation : undefined;
}

/**
 * Can the client show the user a form (elicitation, form mode) on this
 * request? An empty elicitation capability means form mode. Without it, a
 * confirmation is asked in the tool's plain answer instead (the two-call fallback).
 */
export function clientSupportsForms(ctx: ServerContext): boolean {
  const elicitation = elicitationOf(ctx);
  if (!elicitation) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * Can the client open a link for the user (elicitation, URL mode) on this
 * request? Only if it declared elicitation.url: unlike form mode, an empty
 * capability does NOT mean URL mode.
 */
export function clientSupportsUrlElicitation(ctx: ServerContext): boolean {
  return elicitationOf(ctx)?.url !== undefined;
}

/** Did the client list this extension (by its identifier) on this request? */
export function clientDeclaresExtension(ctx: ServerContext, extension: string): boolean {
  const envelope = Envelope.safeParse(ctx.mcpReq.envelope ?? {});
  const extensions = envelope.success ? envelope.data["io.modelcontextprotocol/clientCapabilities"]?.extensions : undefined;
  return extensions !== undefined && extension in extensions;
}
