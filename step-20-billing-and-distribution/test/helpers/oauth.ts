import { env, exports } from "cloudflare:workers";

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
export class Browser {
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

export const queryOf = (url: string) => new URL(url, ORIGIN).search.slice(1);

async function sha256base64url(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let clientId: Promise<string> | undefined;

/** One registered client per test file (registration is rate-limited). */
export function getClientId(browser: Browser): Promise<string> {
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

/** Builds an authorize URL with a fresh PKCE verifier. */
/** Step 16: the default asks for this server's own scopes too (src/scopes.ts), as Claude and ChatGPT ask for everything in scopes_supported. */
export const DEFAULT_SCOPE = "openid profile email offline_access stockroom:read stockroom:write";

export async function startAuthorize(client: string, resource: string | null, scope: string = DEFAULT_SCOPE) {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const authorize = new URL(`${AUTH}/oauth2/authorize`);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: client,
    redirect_uri: REDIRECT,
    scope,
    state: crypto.randomUUID(),
    code_challenge: await sha256base64url(verifier),
    code_challenge_method: "S256",
    ...(resource ? { resource } : {}),
  })) {
    authorize.searchParams.set(key, value);
  }
  return { url: authorize.href, verifier };
}

/** Where a JSON-or-redirect answer from Better Auth points next. */
export async function nextUrl(response: Response): Promise<string> {
  return response.headers.get("location") ?? (await response.json<{ url: string }>()).url;
}

/**
 * Answers "Continue as … or use another account?", which shows whenever a
 * connection starts in a browser that is already signed in.
 */
export async function continueAsSignedInUser(browser: Browser, at: string): Promise<string> {
  if (new URL(at, ORIGIN).pathname !== "/choose-account") return at;
  return (await browser.post("/oauth2/continue", { selected: true, oauth_query: queryOf(at) })).url;
}

/** Consents if asked (consent can be remembered), then swaps the code for a token. */
export async function finish(browser: Browser, client: string, at: string, verifier: string, resource: string | null): Promise<string> {
  let url = at;
  if (new URL(url, ORIGIN).pathname === "/consent") {
    url = (await browser.post("/oauth2/consent", { accept: true, oauth_query: queryOf(url) })).url;
  }
  const code = new URL(url).searchParams.get("code");
  if (!code) throw new Error(`No code in ${url}`);
  const tokenResponse = await browser.fetch(`${AUTH}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client, code_verifier: verifier, ...(resource ? { resource } : {}) }),
  });
  return (await tokenResponse.json<{ access_token: string }>()).access_token;
}

export function readClaims(token: string): { sub: string; org_id: string } {
  return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
}

export interface ConnectOptions {
  /**
   * `null` leaves out the resource indicator, the way a careless client
   * might; the token it gets is then not one /mcp accepts.
   */
  resource?: string | null;
  /**
   * Join this existing company (with `role`) and connect FOR it, through the
   * company picker, the way a real user with two companies would.
   */
  joinOrgId?: string;
  role?: "member" | "admin";
  /** Step 16: the OAuth scopes to ask for (default DEFAULT_SCOPE). */
  scope?: string;
}

/** Signs a NEW user up through the OAuth flow and returns their token. */
export async function connectNewUser(name = "Test User", options: ConnectOptions = {}): Promise<Connection> {
  const { resource = RESOURCE, joinOrgId, role = "member", scope = DEFAULT_SCOPE } = options;
  const browser = new Browser();
  const client = await getClientId(browser);

  const first = await startAuthorize(client, resource, scope);
  const toSignIn = await nextUrl(await browser.fetch(first.url));

  const email = `user-${crypto.randomUUID()}@example.com`;
  const signedUp = await browser.post("/sign-up/email", {
    name,
    email,
    password: crypto.randomUUID(),
    oauth_query: queryOf(toSignIn),
  });

  let token: string;
  if (!joinOrgId) {
    token = await finish(browser, client, signedUp.url, first.verifier, resource);
  } else {
    // An admin would invite them; the test adds the membership directly.
    // During an OAuth flow, sign-up answers with a redirect, not the user, so
    // ask the session who we are.
    const session = await (await browser.fetch(`${AUTH}/get-session`)).json<{ user: { id: string } }>();
    const userId = session.user.id;
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), joinOrgId, userId, role, new Date().toISOString())
      .run();
    // Connect again: with two companies the picker appears, and we choose joinOrgId.
    const second = await startAuthorize(client, resource, scope);
    const toPicker = await continueAsSignedInUser(browser, await nextUrl(await browser.fetch(second.url)));
    if (new URL(toPicker, ORIGIN).pathname !== "/choose-company") throw new Error(`Expected the company picker, got ${toPicker}`);
    await browser.post("/organization/set-active", { organizationId: joinOrgId });
    const afterPick = (await browser.post("/oauth2/continue", { postLogin: true, oauth_query: queryOf(toPicker) })).url;
    token = await finish(browser, client, afterPick, second.verifier, resource);
  }

  if (!resource) return { token, userId: "", orgId: "", email }; // not a JWT: nothing to read
  const claims = readClaims(token);
  return { token, userId: claims.sub, orgId: claims.org_id, email };
}

/**
 * Step 11: ONE new user connected for TWO companies: first for the company
 * sign-up gave them, then (after joining `joinOrgId`) for that one, through
 * the company picker. Both tokens carry the same user ID and different
 * company IDs, the case where per-user state must still be kept apart.
 */
export async function connectSameUserToTwoCompanies(name: string, joinOrgId: string, role: "member" | "admin" = "member"): Promise<[Connection, Connection]> {
  const browser = new Browser();
  const client = await getClientId(browser);
  const first = await startAuthorize(client, RESOURCE);
  const toSignIn = await nextUrl(await browser.fetch(first.url));
  const email = `user-${crypto.randomUUID()}@example.com`;
  const signedUp = await browser.post("/sign-up/email", { name, email, password: crypto.randomUUID(), oauth_query: queryOf(toSignIn) });
  const ownToken = await finish(browser, client, signedUp.url, first.verifier, RESOURCE);
  const own = readClaims(ownToken);

  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), joinOrgId, own.sub, role, new Date().toISOString())
    .run();
  const second = await startAuthorize(client, RESOURCE);
  const toPicker = await continueAsSignedInUser(browser, await nextUrl(await browser.fetch(second.url)));
  if (new URL(toPicker, ORIGIN).pathname !== "/choose-company") throw new Error(`Expected the company picker, got ${toPicker}`);
  await browser.post("/organization/set-active", { organizationId: joinOrgId });
  const afterPick = (await browser.post("/oauth2/continue", { postLogin: true, oauth_query: queryOf(toPicker) })).url;
  const joinedToken = await finish(browser, client, afterPick, second.verifier, RESOURCE);
  const joined = readClaims(joinedToken);
  return [
    { token: ownToken, userId: own.sub, orgId: own.org_id, email },
    { token: joinedToken, userId: joined.sub, orgId: joined.org_id, email },
  ];
}

let shared: Promise<Connection> | undefined;

/** One signed-in user shared by a test file, for tests that only need "a" user. */
export function sharedConnection(): Promise<Connection> {
  shared ??= connectNewUser("Shared Test User");
  return shared;
}
