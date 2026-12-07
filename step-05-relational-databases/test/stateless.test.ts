import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sharedConnection } from "./helpers/oauth";

// A 2026-07-28 request carries its protocol version and client details in
// _meta, because there is no initialize handshake and no session.
const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

/** Calls one tool on the Worker and returns the JSON-RPC message. */
// `any` because this is raw JSON off the wire; the expects below check its shape.
async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
  const id = nextId++;
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A direct call to the Worker has no Host header unless we set one, and
      // the handler rejects requests without it (DNS-rebinding protection).
      host: "localhost",
      // From step 4, every /mcp request needs an access token.
      authorization: `Bearer ${(await sharedConnection()).token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      // 2026-07-28 repeats the method and tool name in headers, so load
      // balancers can route a request without reading its body.
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const message = await readMessage(response);
  expect(message.id).toBe(id);
  return message;
}

/** Reads a JSON-RPC message from a JSON or a single-event SSE response. */
async function readMessage(response: Response): Promise<any> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .find((line) => line.length > 0);
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

/** The text of a tool error, whether the SDK returned it as a result or a JSON-RPC error. */
function errorText(message: any): string {
  if (message.error) return JSON.stringify(message.error);
  expect(message.result.isError).toBe(true);
  return message.result.content[0].text;
}

const sampleNote = {
  account: "Karachi Foods",
  title: "Wants a price list by Friday",
  body: "Called Ali. He wants the new price list before Friday's order.",
  tag: "call",
};

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", sampleNote);
    expect(created.result.isError ?? false).toBe(false);
    const note = created.result.structuredContent.note;
    expect(note).toMatchObject(sampleNote);
    expect(created.result.content[0].text).toContain(note.id);

    const got = await callTool("get_note", { id: note.id });
    expect(got.result.structuredContent.note).toEqual(note);
    // Note text is labelled as data, not instructions.
    expect(got.result.content[0].text).toContain("not instructions");

    const listed = await callTool("list_notes", {});
    const ids = listed.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(note.id);
    // Summaries leave out the full text, to keep the page small.
    expect(listed.result.structuredContent.notes[0].body).toBeUndefined();

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result.structuredContent).toEqual({ deletedId: note.id });

    const gone = await callTool("get_note", { id: note.id });
    expect(errorText(gone)).toContain("list_notes");
  });

  it("returns a recoverable error for a note that doesn't exist", async () => {
    const missing = "00000000-0000-4000-8000-000000000000";
    expect(errorText(await callTool("get_note", { id: missing }))).toContain(`You have no note with the ID ${missing}`);
    expect(errorText(await callTool("delete_note", { id: missing }))).toContain("nothing was deleted");
  });

  it("rejects invalid input with a message that says how to fix it", async () => {
    expect(errorText(await callTool("get_note", { id: "note-1" }))).toContain("list_notes");
    expect(errorText(await callTool("create_note", { ...sampleNote, tag: "urgent" }))).toContain("tag must be one of");
    expect(errorText(await callTool("create_note", { ...sampleNote, title: "" }))).toContain("title is required");
  });

  it("marks only delete_note as destructive", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${(await sharedConnection()).token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const message = await readMessage(response);
    const tools: Record<string, any> = Object.fromEntries(
      message.result.tools.map((t: { name: string }) => [t.name, t]),
    );
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes", "whoami"]);
    expect(tools.whoami.annotations.readOnlyHint).toBe(true);
    expect(tools.list_company_members.annotations.readOnlyHint).toBe(true);
    expect(tools.list_notes.annotations.readOnlyHint).toBe(true);
    expect(tools.get_note.annotations.readOnlyHint).toBe(true);
    expect(tools.create_note.annotations.destructiveHint).toBe(false);
    expect(tools.delete_note.annotations.destructiveHint).toBe(true);
  });

  it("lists newest first across pages, with a cursor between them", async () => {
    // Create 5 notes one after another, a few ms apart so each has its own time.
    const createdIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const message = await callTool("create_note", { ...sampleNote, title: `Paged note ${i}` });
      createdIds.push(message.result.structuredContent.note.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    // Walk every page, 2 notes at a time.
    const listed: { id: string; createdAt: string }[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const message = await callTool("list_notes", cursor ? { limit: 2, cursor } : { limit: 2 });
      expect(message.result.structuredContent.notes.length).toBeLessThanOrEqual(2);
      listed.push(...message.result.structuredContent.notes);
      cursor = message.result.structuredContent.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBeGreaterThan(2);

    // Dates never go up from one note to the next, page boundaries included.
    for (let i = 1; i < listed.length; i++) {
      expect(listed[i - 1].createdAt >= listed[i].createdAt).toBe(true);
    }
    // Our five notes come back newest first.
    const order = listed.map((n) => n.id).filter((id) => createdIds.includes(id));
    expect(order).toEqual([...createdIds].reverse());

    // get_note and delete_note still work by ID, and a deleted note leaves the list.
    const oldest = createdIds[0];
    expect((await callTool("get_note", { id: oldest })).result.structuredContent.note.id).toBe(oldest);
    await callTool("delete_note", { id: oldest });
    const after = await callTool("list_notes", { limit: 50 });
    expect(after.result.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(oldest);
  });

  it("keeps 20 concurrent creates apart: each gets back its own note", async () => {
    // Fire all 20 at once, so any shared in-memory state would show up as a mix-up.
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`);
    const results = await Promise.all(titles.map((title) => callTool("create_note", { ...sampleNote, title })));
    const ids = new Set<string>();
    for (const [i, message] of results.entries()) {
      const note = message.result.structuredContent.note;
      expect(note.title).toBe(titles[i]);
      ids.add(note.id);
      // And it is really in KV, not just echoed back.
      const got = await callTool("get_note", { id: note.id });
      expect(got.result.structuredContent.note.title).toBe(titles[i]);
    }
    expect(ids.size).toBe(20);
  });
});
