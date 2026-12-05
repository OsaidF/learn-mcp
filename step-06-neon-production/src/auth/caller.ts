import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Who is calling, as every tool, resource and prompt handler sees it.
 *
 * - userId: the token's subject, checked by its signature.
 * - orgId: the company the user chose when they connected. It comes from the
 *   verified token's org_id claim, never from a tool argument, so a caller
 *   can't ask for another company's data by passing a different ID.
 * - role: looked up in D1's member table on this request, not read from the
 *   token. Removing or demoting someone takes effect on their next call.
 */
export const Caller = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(["admin", "member"]),
});
export type Caller = z.infer<typeof Caller>;

/** Where /mcp puts the caller inside the SDK's AuthInfo. */
const CALLER_KEY = "caller";

export function toAuthInfo(caller: Caller, token: string, details: Omit<AuthInfo, "token" | "extra">): AuthInfo {
  return { ...details, token, extra: { [CALLER_KEY]: caller } };
}

/**
 * The caller for this request, from the context the SDK hands every handler
 * (its second argument). Throws if it is missing: /mcp only runs handlers after
 * verifying a token, so a missing caller is a bug, never a normal case.
 */
export function getCaller(ctx: { http?: { authInfo?: AuthInfo } }): Caller {
  return Caller.parse(ctx.http?.authInfo?.extra?.[CALLER_KEY]);
}
