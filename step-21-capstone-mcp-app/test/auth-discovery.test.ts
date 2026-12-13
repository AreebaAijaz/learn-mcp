import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// What an MCP client reads before it signs anyone in. The tests run with
// BETTER_AUTH_URL = http://localhost:8787 (see vitest.config.ts).
const ORIGIN = "http://localhost:8787";
const ISSUER = `${ORIGIN}/api/auth`;

// `any` because these are raw JSON documents; the expects check their shape.
async function getJson(path: string): Promise<{ status: number; body: any }> {
  const response = await exports.default.fetch(`${ORIGIN}${path}`, { headers: { host: "localhost:8787" } });
  return { status: response.status, body: await response.json().catch(() => null) };
}

describe("protected-resource metadata (RFC 9728)", () => {
  it("names /mcp as the resource and this Worker as its authorization server", async () => {
    const { status, body } = await getJson("/.well-known/oauth-protected-resource/mcp");
    expect(status).toBe(200);
    expect(body.resource).toBe(`${ORIGIN}/mcp`);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.bearer_methods_supported).toEqual(["header"]);
  });
});

describe("authorization-server metadata (RFC 8414)", () => {
  for (const path of ["/.well-known/oauth-authorization-server/api/auth", "/.well-known/oauth-authorization-server"]) {
    it(`is served at ${path}`, async () => {
      const { status, body } = await getJson(path);
      expect(status).toBe(200);
      expect(body.issuer).toBe(ISSUER);
      expect(body.authorization_endpoint).toBe(`${ISSUER}/oauth2/authorize`);
      expect(body.token_endpoint).toBe(`${ISSUER}/oauth2/token`);
      expect(body.code_challenge_methods_supported).toContain("S256"); // PKCE, required by OAuth 2.1
    });
  }

  it("prefers CIMD and keeps DCR as the fallback", async () => {
    const { body } = await getJson("/.well-known/oauth-authorization-server/api/auth");
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
  });
});

describe("sign-in pages", () => {
  for (const path of ["/sign-in", "/choose-company", "/consent"]) {
    it(`serves ${path} as HTML that can't be framed`, async () => {
      const response = await exports.default.fetch(`${ORIGIN}${path}`, { headers: { host: "localhost:8787" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    });
  }
});
