import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getNote, listNotes, newNoteId, notePrefix, putNote } from "../src/notes/store";
import { type Connection, connect, MCP_URL } from "./oauth";

// Each user sees only their own notes, and only admins may list members.
// Two real users, each signed up through the OAuth flow, each in their own
// personal company.

let nextId = 1;

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

async function rpc<T>(token: string, method: string, params: Record<string, unknown>): Promise<{ result?: T; error?: { message: string } }> {
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  expect(response.status).toBe(200);
  const raw = await response.text();
  const data = raw.includes("data: ") ? raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : raw;
  return JSON.parse(data);
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { result } = await rpc<ToolResult>(token, "tools/call", { name, arguments: args });
  if (!result) throw new Error(`no result from ${name}`);
  return result;
}

let alice: Connection;
let bob: Connection;
let aliceNoteId: string;

beforeAll(async () => {
  [alice, bob] = await Promise.all([connect(), connect()]);
  const created = await callTool(alice.accessToken, "create_note", {
    title: "Alice's private call",
    body: "Discount agreed with Karachi Foods.",
    category: "call",
  });
  aliceNoteId = created.structuredContent?.id as string;
});

describe("one user can't reach another user's notes", () => {
  it("stores the note under the owner's company and user", async () => {
    expect(await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${aliceNoteId}`)).not.toBeNull();
    // Nothing is left at the old, unscoped key.
    expect(await env.NOTES.get(`note:${aliceNoteId}`)).toBeNull();
  });

  it("get_note: Bob gets 'no note has that ID' for Alice's note", async () => {
    const result = await callTool(bob.accessToken, "get_note", { id: aliceNoteId });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("No note has the ID");
    expect(JSON.stringify(result)).not.toContain("Karachi Foods");
  });

  it("list_notes: Bob doesn't see Alice's note; Alice does", async () => {
    const bobs = await callTool(bob.accessToken, "list_notes", { limit: 50 });
    expect(JSON.stringify(bobs)).not.toContain(aliceNoteId);
    const alices = await callTool(alice.accessToken, "list_notes", { limit: 50 });
    expect(JSON.stringify(alices)).toContain(aliceNoteId);
  });

  it("delete_note: Bob can't delete Alice's note", async () => {
    const result = await callTool(bob.accessToken, "delete_note", { id: aliceNoteId });
    expect(result.isError).toBe(true);
    const stillThere = await callTool(alice.accessToken, "get_note", { id: aliceNoteId });
    expect(stillThere.isError).toBeFalsy();
  });

  it("resources: Bob can't list or read Alice's note:// resource", async () => {
    const list = await rpc<{ resources: { uri: string }[] }>(bob.accessToken, "resources/list", {});
    expect(list.result?.resources.map((r) => r.uri)).not.toContain(`note://${aliceNoteId}`);
    const read = await rpc(bob.accessToken, "resources/read", { uri: `note://${aliceNoteId}` });
    expect(read.result).toBeUndefined();
    expect(read.error).toBeDefined();
  });

  it("keeps two users in the same company apart too", async () => {
    // Same company, different users: the store keys still differ by user.
    const sameCompany = { orgId: "org-shared", userId: "user-one" };
    const colleague = { orgId: "org-shared", userId: "user-two" };
    const id = newNoteId(new Date());
    await putNote(env.NOTES, sameCompany, {
      id, title: "Mine", body: "Only mine.", category: "general", createdAt: new Date().toISOString(),
    });
    expect((await getNote(env.NOTES, colleague, id)).status).toBe("missing");
    expect((await listNotes(env.NOTES, colleague, { limit: 50 })).notes).toHaveLength(0);
    expect(notePrefix(sameCompany)).not.toBe(notePrefix(colleague));
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company's members for an admin", async () => {
    const result = await callTool(alice.accessToken, "list_company_members");
    expect(result.isError).toBeFalsy();
    const members = result.structuredContent?.members as { email: string; role: string }[];
    expect(members).toEqual([expect.objectContaining({ email: alice.email, role: "admin" })]);
    // Only Alice's company: Bob is in his own.
    expect(JSON.stringify(result)).not.toContain(bob.email);
  });

  it("returns a clear 403-style error to a member", async () => {
    const member = await connect();
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(member.userId, member.orgId)
      .run();
    const result = await callTool(member.accessToken, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect(result.content[0]?.text).toContain("only company admins");
    expect(result.structuredContent).toBeUndefined();
  });
});
