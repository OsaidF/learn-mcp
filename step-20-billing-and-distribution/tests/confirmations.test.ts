import { env } from "cloudflare:workers";
import { createRequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { argumentsDigest, CONFIRMATION_TTL_SECONDS, FORM_KEY } from "../src/confirm/confirmation";
import { hasDatabase } from "./db";
import { callTool, confirmationAsked, rpc2026, type ToolResult } from "./mcp";
import { type Connection, connect, connectTo } from "./oauth";

// Confirmations for destructive and irreversible tools (step 16, SECURITY.md R1).
//
// The tools here need only D1 and KV (remove_member, update_company_settings),
// so these tests run without Neon. Each refusal is checked twice: the answer
// says why, and nothing changed.

const FORMS = { elicitation: { form: {} } };

type InputRequired = {
  resultType: "input_required";
  inputRequests: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: { properties: Record<string, unknown>; required: string[] } } }>;
  requestState: string;
};
type Answer = ToolResult & Partial<InputRequired>;

const addMember = (userId: string, orgId: string, role: "admin" | "member") =>
  env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, userId, role, Date.now())
    .run();

const isMember = async (who: Connection, orgId: string) =>
  Boolean(await env.AUTH_DB.prepare("select 1 as x from member where userId = ? and organizationId = ?").bind(who.userId, orgId).first());

/** An admin and a member of the admin's company, for remove_member. */
async function companyWithMember() {
  const [admin, member] = await Promise.all([connect(), connect()]);
  await addMember(member.userId, admin.orgId, "member");
  return { admin, member };
}

/** tools/call in the 2026-07-28 protocol, with forms declared, and any retry fields. */
async function call(who: Connection, name: string, args: Record<string, unknown>, retry: Record<string, unknown> = {}, capabilities: Record<string, unknown> = FORMS) {
  const { result, error } = await rpc2026<Answer>(who.accessToken, "tools/call", { name, arguments: args, ...retry }, capabilities);
  if (!result) throw new Error(`no result from ${name}: ${error?.message}`);
  return result;
}

const accept = (text: string) => ({ [FORM_KEY]: { action: "accept", content: { confirm_text: text } } });
const textOf = (answer: Answer) => answer.content?.[0]?.text ?? "";

describe("form-mode confirmation (client declares elicitation)", () => {
  it("answers input_required with a form that says what will happen and asks only for the word", async () => {
    const { admin, member } = await companyWithMember();
    const asked = await call(admin, "remove_member", { email: member.email });
    expect(asked.resultType).toBe("input_required");
    expect(typeof asked.requestState).toBe("string");
    const request = asked.inputRequests![FORM_KEY]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain(member.email);
    expect(request.params.message).toContain("can't be undone");
    // One field, the confirmation word: never a password, token or payment detail.
    expect(Object.keys(request.params.requestedSchema.properties)).toEqual(["confirm_text"]);
    expect(JSON.stringify(request.params.requestedSchema)).not.toMatch(/password|secret|token|card|cvv|iban/i);
    // The state is signed, not readable data: no email, no IDs.
    expect(asked.requestState).not.toContain(member.email);
    // Asking changed nothing.
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("acts once the user types the word and the state comes back unchanged", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const asked = await call(admin, "remove_member", args);
    const done = await call(admin, "remove_member", args, { requestState: asked.requestState, inputResponses: accept(member.email.toUpperCase()) });
    expect(done.isError, textOf(done)).toBeFalsy();
    expect(await isMember(member, admin.orgId)).toBe(false);
  });

  it("does nothing when the user declines or cancels", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    for (const action of ["decline", "cancel"]) {
      const asked = await call(admin, "remove_member", args);
      const answer = await call(admin, "remove_member", args, { requestState: asked.requestState, inputResponses: { [FORM_KEY]: { action } } });
      expect(answer.isError).toBe(true);
      expect(textOf(answer)).toContain("didn't confirm");
    }
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("asks again, with a fresh state, when the typed word is wrong", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const asked = await call(admin, "remove_member", args);
    const again = await call(admin, "remove_member", args, { requestState: asked.requestState, inputResponses: accept("yes") });
    expect(again.resultType).toBe("input_required");
    expect(again.inputRequests![FORM_KEY]!.params.message).toContain("didn't match");
    expect(again.requestState).not.toBe(asked.requestState);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });
});

describe("refusals: nothing is done when the confirmation is", () => {
  it("missing (an answer with no state)", async () => {
    const { admin, member } = await companyWithMember();
    const answer = await call(admin, "remove_member", { email: member.email }, { inputResponses: accept(member.email) });
    expect(answer.isError).toBe(true);
    expect(textOf(answer)).toMatch(/^Refused: this retry of remove_member came without the confirmation/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("changed in transit (one character of the state altered)", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const asked = await call(admin, "remove_member", args);
    const state = asked.requestState!;
    const flipped = state.slice(0, 10) + (state[10] === "A" ? "B" : "A") + state.slice(11);
    const answer = await call(admin, "remove_member", args, { requestState: flipped, inputResponses: accept(member.email) });
    expect(textOf(answer)).toMatch(/^Refused: the confirmation sent with remove_member isn't one this server issued/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("forged with another key", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const forged = await mint(admin, "remove_member", args, { key: "an-attackers-own-key-that-is-long-enough-0123" });
    const answer = await call(admin, "remove_member", args, { requestState: forged, inputResponses: accept(member.email) });
    expect(textOf(answer)).toMatch(/isn't one this server issued/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("expired", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const stale = await mint(admin, "remove_member", args, { ttlSeconds: -1 });
    const answer = await call(admin, "remove_member", args, { requestState: stale, inputResponses: accept(member.email) });
    expect(textOf(answer)).toMatch(/^Refused: the confirmation for remove_member expired/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("for other arguments (confirmed removing one member, sent to remove another)", async () => {
    const { admin, member } = await companyWithMember();
    const other = await connect();
    await addMember(other.userId, admin.orgId, "member");
    const asked = await call(admin, "remove_member", { email: other.email });
    const answer = await call(admin, "remove_member", { email: member.email }, { requestState: asked.requestState, inputResponses: accept(member.email) });
    expect(textOf(answer)).toMatch(/^Refused: this confirmation was for a different call/);
    expect(await isMember(member, admin.orgId)).toBe(true);
    expect(await isMember(other, admin.orgId)).toBe(true);
  });

  it("for another tool", async () => {
    const { admin, member } = await companyWithMember();
    const asked = await call(admin, "update_company_settings", { currency: "EUR" });
    const answer = await call(admin, "remove_member", { email: member.email }, { requestState: asked.requestState, inputResponses: accept(member.email) });
    expect(textOf(answer)).toMatch(/^Refused: this confirmation was for a different call/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("from another user in the same company", async () => {
    const { admin, member } = await companyWithMember();
    const coAdmin = await connect();
    await addMember(coAdmin.userId, admin.orgId, "admin");
    const coAdminHere = await connectTo(coAdmin, admin.orgId);
    const args = { email: member.email };
    const asked = await call(coAdminHere, "remove_member", args);
    const answer = await call(admin, "remove_member", args, { requestState: asked.requestState, inputResponses: accept(member.email) });
    expect(textOf(answer)).toMatch(/^Refused \(403\): this confirmation for remove_member was given to another user or company/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("replayed by a user from another company, through either way of confirming", async () => {
    // The victim's admin is asked to confirm removing their member. An admin of
    // ANOTHER company gets hold of that state (or the fallback token) and sends
    // it with the very same arguments.
    const { admin: victim, member } = await companyWithMember();
    const attacker = await connect();
    expect(attacker.orgId).not.toBe(victim.orgId);
    const args = { email: member.email };

    const form = await call(victim, "remove_member", args);
    const viaForm = await call(attacker, "remove_member", args, { requestState: form.requestState, inputResponses: accept(member.email) });

    const fallback = confirmationAsked(await callTool(victim.accessToken, "remove_member", args))!;
    const viaToken = await callTool(attacker.accessToken, "remove_member", { ...args, confirmation_token: fallback.token, confirm_text: fallback.word });

    for (const answer of [viaForm, viaToken]) {
      expect(answer.isError).toBe(true);
      // The member isn't in the attacker's company, so its own check refuses first,
      // and the seal would refuse it anyway: never a removal.
      expect(textOf(answer)).toMatch(/isn't a member|another user or company/);
    }
    expect(await isMember(member, victim.orgId)).toBe(true);

    // Even where the attacker's own check passes (a tool with no target, the
    // same arguments in both companies), the seal is bound to the victim.
    const settings = { currency: "JPY", fiscal_year_start_month: 4, sales_threshold: 777 };
    const victimsAsk = confirmationAsked(await callTool(victim.accessToken, "update_company_settings", settings))!;
    const replayed = await callTool(attacker.accessToken, "update_company_settings", { ...settings, confirmation_token: victimsAsk.token, confirm_text: "UPDATE" });
    expect(replayed.content[0]?.text).toMatch(/^Refused \(403\).*another user or company/);
    const formState = (await call(victim, "update_company_settings", settings)).requestState;
    const replayedForm = await call(attacker, "update_company_settings", settings, { requestState: formState, inputResponses: accept("UPDATE") });
    expect(textOf(replayedForm)).toMatch(/^Refused \(403\).*another user or company/);
    // (Settings live in Neon: without a database the refusals above are the proof.)
    if (hasDatabase) {
      const attackersSettings = await callTool(attacker.accessToken, "get_company_settings");
      expect(attackersSettings.structuredContent?.currency).not.toBe("JPY");
    }
  });

  it("used before (each confirmation works once, even for the same call again)", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    // Form way: removed, let back in, then the same state replayed.
    const asked = await call(admin, "remove_member", args);
    const first = await call(admin, "remove_member", args, { requestState: asked.requestState, inputResponses: accept(member.email) });
    expect(first.isError, textOf(first)).toBeFalsy();
    await addMember(member.userId, admin.orgId, "member");
    const replay = await call(admin, "remove_member", args, { requestState: asked.requestState, inputResponses: accept(member.email) });
    expect(textOf(replay)).toMatch(/^Refused: this confirmation for remove_member was already used/);
    expect(await isMember(member, admin.orgId)).toBe(true);

    // Two-call way: the same.
    const fallback = confirmationAsked(await callTool(admin.accessToken, "remove_member", args))!;
    const once = await callTool(admin.accessToken, "remove_member", { ...args, confirmation_token: fallback.token, confirm_text: fallback.word });
    expect(once.isError, once.content[0]?.text).toBeFalsy();
    await addMember(member.userId, admin.orgId, "member");
    const twice = await callTool(admin.accessToken, "remove_member", { ...args, confirmation_token: fallback.token, confirm_text: fallback.word });
    expect(twice.content[0]?.text).toMatch(/already used/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("a form's state sent back as a fallback token", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const asked = await call(admin, "remove_member", args);
    const answer = await callTool(admin.accessToken, "remove_member", { ...args, confirmation_token: asked.requestState, confirm_text: member.email });
    expect(answer.content[0]?.text).toMatch(/^Refused: this confirmation was for a different call/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });
});

describe("two-call fallback (client without elicitation)", () => {
  it("answers 'not done yet' with the summary and a token, then acts only when the token and the typed word come back", async () => {
    const { admin, member } = await companyWithMember();
    const args = { email: member.email };
    const first = await callTool(admin.accessToken, "remove_member", args);
    expect(first.isError).toBe(true);
    expect(first.content[0]?.text).toMatch(/^Not done yet: remove_member needs the user's confirmation first/);
    expect(first.content[0]?.text).toContain("Never type the word for them");
    const asked = confirmationAsked(first)!;
    expect(asked.word).toBe(member.email);
    expect(await isMember(member, admin.orgId)).toBe(true);

    // The token with nothing typed, or the wrong word: refused, token not used up.
    const noWord = await callTool(admin.accessToken, "remove_member", { ...args, confirmation_token: asked.token });
    expect(noWord.content[0]?.text).toMatch(/^Nothing was done: confirm_text doesn't match/);
    const wrong = await callTool(admin.accessToken, "remove_member", { ...args, confirmation_token: asked.token, confirm_text: "yes" });
    expect(wrong.content[0]?.text).toMatch(/^Nothing was done: confirm_text doesn't match/);
    expect(await isMember(member, admin.orgId)).toBe(true);

    const done = await callTool(admin.accessToken, "remove_member", { ...args, confirmation_token: asked.token, confirm_text: ` ${member.email} ` });
    expect(done.isError, done.content[0]?.text).toBeFalsy();
    expect(await isMember(member, admin.orgId)).toBe(false);
  });

  it("is used for a 2026 client that didn't declare elicitation on the request", async () => {
    const { admin, member } = await companyWithMember();
    const answer = await call(admin, "remove_member", { email: member.email }, {}, {});
    expect(answer.resultType).not.toBe("input_required");
    expect(textOf(answer)).toMatch(/^Not done yet/);
  });

  it("refuses typed text with no token", async () => {
    const { admin, member } = await companyWithMember();
    const answer = await callTool(admin.accessToken, "remove_member", { email: member.email, confirm_text: member.email });
    expect(answer.content[0]?.text).toMatch(/^Refused: this retry of remove_member came without the confirmation/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses a made-up token", async () => {
    const { admin, member } = await companyWithMember();
    const answer = await callTool(admin.accessToken, "remove_member", { email: member.email, confirmation_token: "confirmed", confirm_text: member.email });
    expect(answer.content[0]?.text).toMatch(/isn't one this server issued/);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });
});

describe("what is confirmed", () => {
  it("only consequential calls ask: a plain invite and clearing an empty draft don't", async () => {
    const admin = await connect();
    const invite = await callTool(admin.accessToken, "invite_member", { email: `plain-${crypto.randomUUID()}@example.com` });
    expect(invite.isError, invite.content[0]?.text).toBeFalsy();
    const clear = await callTool(admin.accessToken, "clear_draft");
    expect(clear.structuredContent).toEqual({ cleared: false });
    // ...but inviting an admin does.
    const adminInvite = await callTool(admin.accessToken, "invite_member", { email: `boss-${crypto.randomUUID()}@example.com`, role: "admin" });
    expect(adminInvite.content[0]?.text).toMatch(/^Not done yet: invite_member/);
  });
});

/**
 * A state sealed outside the server, exactly as the server seals one, but
 * with a key or lifetime of the test's choosing: for "expired" and "forged".
 */
async function mint(who: Connection, tool: string, args: Record<string, unknown>, options: { key?: string; ttlSeconds?: number }) {
  const codec = createRequestStateCodec({
    key: options.key ?? (env as unknown as { CONFIRMATION_KEY: string }).CONFIRMATION_KEY,
    ttlSeconds: options.ttlSeconds ?? CONFIRMATION_TTL_SECONDS,
    bind: () => `stockroom.confirmation.v1\0${who.orgId}\0${who.userId}`,
  });
  const exp = Date.now() + (options.ttlSeconds ?? CONFIRMATION_TTL_SECONDS) * 1000;
  const payload = { v: 1, tool, args: await argumentsDigest(args), nonce: crypto.randomUUID(), mode: "form", exp };
  // The bind callback above ignores ctx; mint only needs one to be passed.
  return codec.mint(payload, {} as ServerContext);
}
