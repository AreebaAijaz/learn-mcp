import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser, type Connection } from "./helpers/oauth";

// Each user sees only their own notes, and only admins list members.
//
// The cast:
//   alice  admin of her own company
//   carol  a MEMBER of alice's company (same company, different user)
//   bob    admin of a different company
// carol proves the isolation is per USER, not just per company.

const ORIGIN = "http://localhost:8787";
const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** Sends one JSON-RPC request to /mcp as `who` and returns the JSON-RPC message. */
// `any` because this is raw JSON off the wire; the expects check its shape.
async function rpc(who: Connection, method: string, params: Record<string, unknown> = {}, name?: string): Promise<any> {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: "localhost:8787",
      authorization: `Bearer ${who.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    return JSON.parse(text.split("\n").find((line) => line.startsWith("data: "))!.slice("data: ".length));
  }
  return JSON.parse(text);
}

const callTool = (who: Connection, name: string, args: Record<string, unknown> = {}) =>
  rpc(who, "tools/call", { name, arguments: args }, name).then((m) => m.result);

const errorText = (result: { isError?: boolean; content: { text: string }[] }) => {
  expect(result.isError).toBe(true);
  return result.content[0]!.text;
};

async function createNote(who: Connection, title: string): Promise<string> {
  const result = await callTool(who, "create_note", { account: "Karachi Foods", title, body: `Body of ${title}`, tag: "call" });
  return result.structuredContent.note.id;
}

let alice: Connection, carol: Connection, bob: Connection;
let aliceNote: string;

beforeAll(async () => {
  alice = await connectNewUser("Alice");
  bob = await connectNewUser("Bob");
  carol = await connectNewUser("Carol", { joinOrgId: alice.orgId, role: "member" });
  expect(carol.orgId).toBe(alice.orgId); // same company, different user
  expect(bob.orgId).not.toBe(alice.orgId);
  aliceNote = await createNote(alice, "Alice's private note");
});

describe("notes tools: each user reaches only their own notes", () => {
  it("lets the owner read their note", async () => {
    const result = await callTool(alice, "get_note", { id: aliceNote });
    expect(result.structuredContent.note.title).toBe("Alice's private note");
  });

  for (const [label, who] of [["another company's user", () => bob], ["a colleague in the same company", () => carol]] as const) {
    it(`hides the note from ${label}: get_note says not found`, async () => {
      expect(errorText(await callTool(who(), "get_note", { id: aliceNote }))).toContain("no note with the ID");
    });

    it(`stops ${label} deleting it`, async () => {
      expect(errorText(await callTool(who(), "delete_note", { id: aliceNote }))).toContain("nothing was deleted");
      // Still there for alice.
      expect((await callTool(alice, "get_note", { id: aliceNote })).isError).toBeFalsy();
    });

    it(`leaves it out of ${label}'s list_notes`, async () => {
      const ids = (await callTool(who(), "list_notes", { limit: 50 })).structuredContent.notes.map((n: { id: string }) => n.id);
      expect(ids).not.toContain(aliceNote);
    });
  }

  it("shows it in the owner's own list_notes", async () => {
    const ids = (await callTool(alice, "list_notes", { limit: 50 })).structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(aliceNote);
  });
});

describe("KV keys: both the note and its index entry carry the owner prefix", () => {
  it("stores note: and index: keys under org:<orgId>:user:<userId>:, and nothing unprefixed", async () => {
    const prefix = `org:${alice.orgId}:user:${alice.userId}:`;
    const owned = (await env.NOTES.list({ prefix })).keys.map((k) => k.name).filter((k) => k.endsWith(aliceNote));
    expect(owned).toEqual(expect.arrayContaining([`${prefix}note:${aliceNote}`, expect.stringMatching(new RegExp(`^${prefix}index:\\d{13}:${aliceNote}$`))]));
    expect(owned).toHaveLength(2);

    // Every key in the namespace that mentions this note is under alice's prefix.
    const all = (await env.NOTES.list()).keys.map((k) => k.name).filter((k) => k.includes(aliceNote));
    expect(all.every((k) => k.startsWith(prefix))).toBe(true);
  });

  it("can't be tricked into another user's index with a cursor from their listing", async () => {
    // Give alice enough notes for a second page, and take her cursor.
    await createNote(alice, "Alice page 2a");
    await createNote(alice, "Alice page 2b");
    const page = (await callTool(alice, "list_notes", { limit: 1 })).structuredContent;
    expect(page.nextCursor).toBeTruthy();

    // bob replays alice's cursor: KV keeps applying bob's own prefix, so he
    // either gets an error or his own (empty) list, never alice's summaries.
    const replay = await callTool(bob, "list_notes", { limit: 50, cursor: page.nextCursor });
    if (!replay.isError) {
      const ids = replay.structuredContent.notes.map((n: { id: string }) => n.id);
      expect(ids).not.toContain(aliceNote);
      expect(replay.structuredContent.notes).toEqual([]);
    }
  });
});

describe("note:// resources use the same prefix", () => {
  it("lists only the caller's own notes in resources/list", async () => {
    const uris = async (who: Connection) => (await rpc(who, "resources/list")).result.resources.map((r: { uri: string }) => r.uri);
    expect(await uris(alice)).toContain(`note://${aliceNote}`);
    expect(await uris(bob)).not.toContain(`note://${aliceNote}`);
    expect(await uris(carol)).not.toContain(`note://${aliceNote}`);
  });

  it("marks resources/list private, so no cache shares it between users", async () => {
    const result = (await rpc(alice, "resources/list")).result;
    expect(result.cacheScope).toBe("private");
  });

  it("reads note://<id> for the owner and answers not found for anyone else", async () => {
    const uri = `note://${aliceNote}`;
    const own = await rpc(alice, "resources/read", { uri }, uri);
    expect(own.result.contents[0].text).toContain("Alice's private note");
    for (const other of [bob, carol]) {
      const read = await rpc(other, "resources/read", { uri }, uri);
      expect(read.result).toBeUndefined();
      expect(JSON.stringify(read.error)).toContain("No note exists");
    }
  });
});

describe("list_company_members: admins only, checked inside the handler on every call", () => {
  it("is listed for members too: hiding it would not be a permission check", async () => {
    const names = (await rpc(carol, "tools/list")).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("list_company_members");
  });

  it("refuses a member with a clear 403-style error", async () => {
    const text = errorText(await callTool(carol, "list_company_members"));
    expect(text).toContain("Forbidden (403)");
    expect(text).toContain('your role in this company is "member"');
  });

  it("lists the admin's own company only, with roles", async () => {
    const result = await callTool(alice, "list_company_members");
    expect(result.isError).toBeFalsy();
    const members = result.structuredContent.members as { email: string; role: string }[];
    expect(members.map((m) => [m.email, m.role])).toEqual([
      [alice.email, "admin"],
      [carol.email, "member"],
    ]);
    expect(members.map((m) => m.email)).not.toContain(bob.email);
  });

  it("re-checks the role on every call: promote, then demote, with the same token", async () => {
    const setRole = (role: string) =>
      env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?`).bind(role, carol.userId, alice.orgId).run();

    await setRole("admin");
    expect((await callTool(carol, "list_company_members")).isError).toBeFalsy();

    await setRole("member");
    expect(errorText(await callTool(carol, "list_company_members"))).toContain("Forbidden (403)");
  });
});
