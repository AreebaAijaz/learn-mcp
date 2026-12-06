import { exports } from "cloudflare:workers";

/**
 * Connects to the Worker the way an MCP client does, and returns an access
 * token. It runs the real flow, with no shortcuts: register a client (DCR),
 * authorize with PKCE and the /mcp resource, sign up, consent, then swap the
 * code for a token. So every test that uses a token also proves the flow works.
 */

const ORIGIN = "http://localhost:8787"; // BETTER_AUTH_URL in vitest.config.ts
const AUTH = `${ORIGIN}/api/auth`;
const RESOURCE = `${ORIGIN}/mcp`;
// A loopback redirect, so the test client registers as a "native" app.
const REDIRECT = "http://127.0.0.1:9999/callback";

export interface Connection {
  token: string;
  userId: string;
  orgId: string;
  email: string;
}

/**
 * A tiny browser: keeps cookies between requests and never follows redirects.
 * Each one gets its own made-up IP (cf-connecting-ip, which the rate limiter
 * reads), so signing up several test users doesn't trip the sign-up limit.
 */
class Browser {
  private cookies = new Map<string, string>();
  private ip = `203.0.113.${Math.floor(Math.random() * 254) + 1}`; // TEST-NET-3, never routed

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", ORIGIN);
    headers.set("cf-connecting-ip", this.ip);
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await exports.default.fetch(url, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  }

  /** POSTs JSON and returns the JSON answer, failing loudly on an error. */
  // `any` because these are raw JSON answers from Better Auth.
  async post(path: string, body: unknown): Promise<any> {
    const response = await this.fetch(`${AUTH}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    if (!response.ok) throw new Error(`${path} failed (${response.status}): ${JSON.stringify(json)}`);
    return json;
  }
}

const queryOf = (url: string) => new URL(url, ORIGIN).search.slice(1);

async function sha256base64url(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let clientId: Promise<string> | undefined;

/** One registered client per test file (registration is rate-limited). */
function getClientId(browser: Browser): Promise<string> {
  clientId ??= browser
    .post("/oauth2/register", {
      client_name: "vitest",
      application_type: "native",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    })
    .then((client: { client_id: string }) => client.client_id);
  return clientId;
}

/**
 * Signs a NEW user up through the OAuth flow and returns their token.
 * `resource: null` leaves out the resource indicator, the way a careless
 * client might; the token it gets is then not one /mcp accepts.
 */
export async function connectNewUser(name = "Test User", { resource = RESOURCE as string | null } = {}): Promise<Connection> {
  const browser = new Browser();
  const client = await getClientId(browser);

  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const authorize = new URL(`${AUTH}/oauth2/authorize`);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: client,
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    state: crypto.randomUUID(),
    code_challenge: await sha256base64url(verifier),
    code_challenge_method: "S256",
    ...(resource ? { resource } : {}),
  })) {
    authorize.searchParams.set(key, value);
  }
  const start = await browser.fetch(authorize.href);
  const toSignIn: string = start.headers.get("location") ?? (await start.json<{ url: string }>()).url;

  const email = `user-${crypto.randomUUID()}@example.com`;
  const signedUp = await browser.post("/sign-up/email", {
    name,
    email,
    password: crypto.randomUUID(),
    oauth_query: queryOf(toSignIn),
  });
  const consented = await browser.post("/oauth2/consent", { accept: true, oauth_query: queryOf(signedUp.url) });
  const code = new URL(consented.url).searchParams.get("code");
  if (!code) throw new Error(`No code in ${consented.url}`);

  const tokenResponse = await browser.fetch(`${AUTH}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client, code_verifier: verifier, ...(resource ? { resource } : {}) }),
  });
  const { access_token } = await tokenResponse.json<{ access_token: string }>();
  if (!resource) return { token: access_token, userId: "", orgId: "", email }; // not a JWT: nothing to read
  const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  return { token: access_token, userId: claims.sub, orgId: claims.org_id, email };
}

let shared: Promise<Connection> | undefined;

/** One signed-in user shared by a test file, for tests that only need "a" user. */
export function sharedConnection(): Promise<Connection> {
  shared ??= connectNewUser("Shared Test User");
  return shared;
}
