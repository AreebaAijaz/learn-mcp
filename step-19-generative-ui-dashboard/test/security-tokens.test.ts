import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { getAuth } from "../src/auth-instance";
import { checkTokenClaims } from "../src/token-check";
import { rpc } from "./helpers/mcp";
import { connectNewUser, readClaims, type Connection } from "./helpers/oauth";

// Step 16, SECURITY.md risks 2, 5 and 11: every token is checked for issuer,
// audience (this server's /mcp only) and expiry, by requireMcpAuth AND by our
// own second check; scopes are enforced per tool; the token is never passed on.
vi.setConfig({ testTimeout: 120_000 });

const ORIGIN = "http://localhost:8787";
const RESOURCE = `${ORIGIN}/mcp`;
const ISSUER = `${ORIGIN}/api/auth`;
// Steps 13 to 16 share one D1 database, so they share Better Auth's signing
// keys: a step 15 token has a VALID signature here. Only its issuer and
// audience show it is not for this server.
const STEP_15 = "https://learn-mcp-step-15.muhammadaijaz3333.workers.dev";

let alice: Connection;
let base: Record<string, unknown>;

beforeAll(async () => {
  alice = await connectNewUser("Token Alice");
  // The claims of a real token, so a forged one differs only where a test says.
  base = readClaims(alice.token) as unknown as Record<string, unknown>;
});

/** Signs `payload` with THIS server's own keys (Better Auth's jwt plugin), with the issuer and audience given. */
async function forge(changes: Record<string, unknown>, issuer = ISSUER, audience: string | string[] = RESOURCE, expiresIn = "15m"): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = { ...base, iat: now, ...changes };
  delete payload.iss;
  delete payload.aud;
  if (!("exp" in changes)) delete payload.exp;
  const auth = getAuth() as unknown as {
    api: { signJWT(input: { body: { payload: Record<string, unknown>; overrideOptions?: unknown } }): Promise<{ token: string }> };
  };
  const { token } = await auth.api.signJWT({
    body: { payload, overrideOptions: { jwt: { issuer, audience, ...("exp" in changes ? {} : { expirationTime: expiresIn }) } } },
  });
  return token;
}

function post(token: string, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return exports.default.fetch(RESOURCE, {
    method: "POST",
    headers: {
      // The handler refuses a request without a Host header (DNS-rebinding protection).
      host: "localhost:8787",
      authorization: `Bearer ${token}`,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : typeof params.taskId === "string" ? { "mcp-name": params.taskId } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
        },
      },
    }),
  });
}

describe("token issuer, audience and expiry (two guards)", () => {
  it("accepts a token forged with this server's own issuer and audience (the control for the tests below)", async () => {
    const token = await forge({});
    expect((await post(token, "tools/call", { name: "whoami", arguments: {} })).status).toBe(200);
  });

  it("refuses a token for another audience, a step 15 token, a wrong issuer, an expired token and one with two audiences", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = {
      "another server": await forge({}, ISSUER, "https://billing.example.com/api"),
      "step 15's /mcp": await forge({}, `${STEP_15}/api/auth`, `${STEP_15}/mcp`),
      "step 15 issuer, our audience": await forge({}, `${STEP_15}/api/auth`, RESOURCE),
      "wrong issuer": await forge({}, "https://evil.example.com/api/auth", RESOURCE),
      expired: await forge({ exp: now - 60 }),
      "two audiences": await forge({}, ISSUER, [RESOURCE, "https://billing.example.com/api"]),
    };
    for (const [name, token] of Object.entries(cases)) {
      const response = await post(token, "tools/call", { name: "whoami", arguments: {} });
      expect(response.status, name).toBe(401);
      expect(response.headers.get("www-authenticate"), name).toMatch(/^Bearer /);
    }
  });

  it("our own second check refuses each case by itself, even if the library let one through", () => {
    const now = 1_900_000_000;
    const good = { iss: ISSUER, aud: RESOURCE, exp: now + 60 };
    const expected = { issuer: ISSUER, audience: RESOURCE, nowSeconds: now };
    expect(checkTokenClaims(good, expected)).toEqual({ ok: true });
    expect(checkTokenClaims({ ...good, aud: [RESOURCE, `${ORIGIN}/api/auth/oauth2/userinfo`] }, expected)).toEqual({ ok: true });
    expect(checkTokenClaims({ ...good, aud: `${STEP_15}/mcp` }, expected)).toEqual({ ok: false, reason: "audience" });
    expect(checkTokenClaims({ ...good, aud: [RESOURCE, `${STEP_15}/mcp`] }, expected)).toEqual({ ok: false, reason: "audience" });
    expect(checkTokenClaims({ ...good, aud: undefined }, expected)).toEqual({ ok: false, reason: "audience" });
    expect(checkTokenClaims({ ...good, iss: `${STEP_15}/api/auth` }, expected)).toEqual({ ok: false, reason: "issuer" });
    expect(checkTokenClaims({ ...good, exp: now }, expected)).toEqual({ ok: false, reason: "expired" });
    expect(checkTokenClaims({ ...good, exp: "never" }, expected)).toEqual({ ok: false, reason: "expired" });
  });

  it("a real token names exactly this server's issuer and /mcp", () => {
    const claims = readClaims(alice.token) as unknown as { iss: string; aud: string | string[]; scope: string };
    expect(claims.iss).toBe(ISSUER);
    expect(([] as string[]).concat(claims.aud)).toContain(RESOURCE);
    expect(claims.scope.split(" ")).toEqual(expect.arrayContaining(["stockroom:read", "stockroom:write"]));
  });
});

describe("scopes per tool, 401 and 403", () => {
  it("publishes both scopes in the protected resource metadata and the 401 challenge", async () => {
    const metadata = await (await exports.default.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json<{ scopes_supported: string[] }>();
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining(["stockroom:read", "stockroom:write"]));
    const unsigned = await exports.default.fetch(RESOURCE, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("www-authenticate")).toContain("stockroom:read");
  });

  it("refuses every /mcp call with 403 insufficient_scope when the token has no stockroom scope", async () => {
    const bare = await connectNewUser("No Scope", { scope: "openid profile email offline_access" });
    const response = await post(bare.token, "tools/call", { name: "whoami", arguments: {} });
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toMatch(/insufficient_scope/);
    expect(response.headers.get("www-authenticate")).toContain("stockroom:read");
  });

  it("with read only: read tools and resources work, every write tool gets 403 naming stockroom:write", async () => {
    const reader = await connectNewUser("Read Only", { scope: "openid profile email offline_access stockroom:read" });
    expect((await post(reader.token, "tools/call", { name: "whoami", arguments: {} })).status).toBe(200);
    expect((await post(reader.token, "resources/read", { uri: "schema://sales" })).status).not.toBe(403);
    for (const [name, args] of [
      ["add_to_draft", { customer: "Anyone" }],
      ["clear_draft", {}],
      ["create_order", { customer: "Anyone", lines: [{ product: "Anything", quantity: 1 }] }],
      ["remove_member", { email: "someone@example.com" }],
    ] as const) {
      const response = await post(reader.token, "tools/call", { name, arguments: args });
      expect(response.status, name).toBe(403);
      expect(response.headers.get("www-authenticate"), name).toContain("stockroom:write");
    }
  });

  it("checks the person's role as a second guard: a member with both scopes still can't use an admin tool", async () => {
    const member = await connectNewUser("Scoped Member", { joinOrgId: alice.orgId, role: "member" });
    const result = (await rpc(member, "tools/call", { name: "remove_member", arguments: { email: alice.email } }, "remove_member")).result;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/admin/i);
  });

  it("refuses tasks/cancel without the write scope", async () => {
    const reader = await connectNewUser("Read Only Tasks", { scope: "openid profile email offline_access stockroom:read" });
    const response = await post(reader.token, "tasks/cancel", { taskId: "ABCDEFGHJK" });
    const body = await response.text();
    expect(body, body).toMatch(/stockroom:write/);
    expect(body).not.toMatch(/"resultType":"complete"/);
  });
});

describe("no token passthrough", () => {
  it("only the auth gate reads the Authorization header, and no outbound call carries a token", async () => {
    const files = Object.entries(env.TEST_SOURCES);
    expect(files.length).toBeGreaterThan(30);
    for (const [file, source] of files) {
      const readsHeader = /headers\.get\(\s*["']authorization["']\s*\)/i.test(source);
      if (file !== "index.ts") expect(readsHeader, file).toBe(false);
      // No fetch() anywhere sends an Authorization or a Bearer header on.
      expect(/fetch\([^)]*\)[\s\S]{0,200}authorization/i.test(source) && file !== "index.ts", file).toBe(false);
      expect(source, file).not.toMatch(/["']Bearer \$\{/);
    }
  });
});
