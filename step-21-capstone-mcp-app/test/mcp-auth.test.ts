import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectNewUser, type Connection } from "./helpers/oauth";

// The token check on /mcp, and the identity tool handlers receive.

const ORIGIN = "http://localhost:8787";
const RESOURCE_METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** POSTs one tools/call to /mcp, with the given Authorization header (or none). */
function callTool(name: string, args: Record<string, unknown>, authorization?: string): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
  });
}

/** Reads the JSON-RPC message from a JSON or single-event SSE response. */
// `any` because this is raw JSON off the wire; the expects check its shape.
async function message(response: Response): Promise<any> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(data!.slice("data: ".length));
  }
  return JSON.parse(text);
}

async function whoami(connection: Connection, args: Record<string, unknown> = {}) {
  const response = await callTool("whoami", args, `Bearer ${connection.token}`);
  expect(response.status).toBe(200);
  return (await message(response)).result;
}

function expectSignInChallenge(response: Response) {
  expect(response.status).toBe(401);
  const challenge = response.headers.get("www-authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer /);
  // This pointer is what makes Claude and ChatGPT start the sign-in flow.
  expect(challenge).toContain(`resource_metadata="${RESOURCE_METADATA}"`);
  return challenge;
}

describe("/mcp without a valid token", () => {
  it("answers 401 with a challenge that points to the discovery document", async () => {
    const response = await callTool("whoami", {});
    expectSignInChallenge(response);
    const body = await response.json<{ jsonrpc: string; error: { message: string } }>();
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.message).toBeTruthy();
  });

  it("guards GET too (the subscriptions/listen stream), not only POST", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      headers: { host: "localhost:8787", accept: "text/event-stream" },
    });
    expectSignInChallenge(response);
  });

  it("refuses a token that isn't a token", async () => {
    const challenge = expectSignInChallenge(await callTool("whoami", {}, "Bearer not-a-real-token"));
    expect(challenge).toContain('error="invalid_token"');
  });

  it("refuses a real token whose company was edited (the signature no longer matches)", async () => {
    const real = await connectNewUser("Tamperer");
    const [header, payload, signature] = real.token.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
    const forged = btoa(JSON.stringify({ ...claims, org_id: "someone-elses-company" })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expectSignInChallenge(await callTool("whoami", {}, `Bearer ${header}.${forged}.${signature}`));
  });

  it("refuses a token that wasn't issued for /mcp (no resource indicator)", async () => {
    const notForUs = await connectNewUser("No Resource", { resource: null });
    expectSignInChallenge(await callTool("whoami", {}, `Bearer ${notForUs.token}`));
  });

  it("lets a browser's CORS preflight through without a token", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "OPTIONS",
      headers: { host: "localhost:8787", origin: ORIGIN, "access-control-request-method": "POST" },
    });
    expect(response.status).not.toBe(401);
  });
});

describe("the identity inside tool handlers", () => {
  it("gives the user and company from the token, and the role from the membership table", async () => {
    const alice = await connectNewUser("Alice");
    const result = await whoami(alice);
    expect(result.structuredContent).toEqual({ userId: alice.userId, orgId: alice.orgId, role: "manager", tier: "shared" });
  });

  it("ignores a company passed as a tool argument", async () => {
    const bob = await connectNewUser("Bob");
    const result = await whoami(bob, { orgId: "another-company", userId: "another-user" });
    // Either the extra arguments are rejected, or they're ignored: never used.
    if (!result.isError) expect(result.structuredContent).toEqual({ userId: bob.userId, orgId: bob.orgId, role: "manager", tier: "shared" });
  });

  it("sees a demotion on the very next call, with the same token", async () => {
    const carol = await connectNewUser("Carol");
    expect((await whoami(carol)).structuredContent.role).toBe("manager");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(carol.userId).run();
    expect((await whoami(carol)).structuredContent.role).toBe("staff");
  });

  it("refuses a removed member on the very next call, with the same token", async () => {
    const dave = await connectNewUser("Dave");
    await whoami(dave);
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(dave.userId).run();
    const response = await callTool("whoami", {}, `Bearer ${dave.token}`);
    expect(response.status).toBe(403);
    expect((await response.json<{ error: { message: string } }>()).error.message).toContain("no longer a member");
  });
});
