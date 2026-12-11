import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { ISSUED_SCOPES } from "./scopes";
import { createCimdFetcher } from "./cimd-fetch";

/**
 * Better Auth: the OAuth authorization server for our MCP server.
 *
 * One Worker plays both OAuth roles:
 *   - authorization server (this file): signs people in, asks for consent,
 *     issues access tokens, and publishes the discovery documents;
 *   - resource server (/mcp, protected in the next prompt): accepts only
 *     tokens that this server issued FOR /mcp.
 *
 * Everything Better Auth stores (users, sessions, companies, members, OAuth
 * clients, consents, tokens, signing keys, rate-limit counters) lives in D1.
 * This file takes its inputs as arguments and never imports the Workers
 * runtime, so Better Auth's CLI (`npx auth generate`, which runs in Node) can
 * load it to work out the schema. auth-instance.ts builds the real instance
 * from the Worker's bindings.
 */

/** What the auth server needs from outside. */
export interface AuthConfig {
  /** The public origin, e.g. https://learn-mcp-step-17.<you>.workers.dev (http://localhost:8787 in dev). */
  baseURL: string;
  /** BETTER_AUTH_SECRET. */
  secret: string;
  /** The D1 binding. */
  db: D1Database;
  /** Lets background work finish after the response (Workers' waitUntil). */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * The MCP endpoint's canonical URL. Tokens are "audience-bound" to it: a token
 * issued for any other server is refused, and ours is refused elsewhere.
 */
export function mcpResource(baseURL: string): string {
  return `${baseURL.replace(/\/$/, "")}/mcp`;
}

/** Where Better Auth's own endpoints live. Pages and /mcp stay outside it. */
export const AUTH_BASE_PATH = "/api/auth";

/** The pages the OAuth flow sends the browser to (served by pages.ts). */
export const PAGES = {
  signIn: "/sign-in",
  chooseAccount: "/choose-account",
  chooseCompany: "/choose-company",
  consent: "/consent",
} as const;

/** The access-token claim that carries the company the user connected for. */
export const ORG_CLAIM = "org_id";

/** The company IDs a user belongs to, oldest membership first. */
export async function listMembershipOrgIds(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC`,
  )
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((r) => r.organizationId);
}

export function createAuth({ baseURL, secret, db, waitUntil }: AuthConfig) {
  const baseOrigin = baseURL.replace(/\/$/, "");
  const auth = betterAuth({
    // Public URL of this Worker. Better Auth builds the issuer, redirect and
    // discovery URLs from it, so it must match the URL clients connect to.
    baseURL: baseOrigin,
    // Better Auth's routes sit under /api/auth, so they can't clash with /mcp
    // or our pages. The issuer becomes <baseURL>/api/auth.
    basePath: AUTH_BASE_PATH,
    // Signs cookies, the OAuth query passed between pages, and encrypts the
    // JWT signing keys at rest. A Wrangler secret, never committed.
    secret,
    // The D1 binding itself: Better Auth detects D1 and uses its D1 dialect.
    database: db,
    // Only our own origin may send browser requests with cookies to /api/auth.
    trustedOrigins: [baseOrigin],

    // Choice 1: email and password. requireEmailVerification stays off here
    // because there is no email sender yet; turn it on before real clients.
    emailAndPassword: {
      enabled: true,
      autoSignIn: true, // sign-up signs the user straight in, so the OAuth flow continues
      minPasswordLength: 10,
    },

    // Rate limits stored in D1, so they hold across every Worker isolate.
    // (The default in-memory store would reset per isolate.) Applies to all
    // /api/auth routes, including the open /oauth2/register (DCR) endpoint.
    rateLimit: { enabled: true, storage: "database" },

    advanced: {
      // Cloudflare puts the caller's real IP in cf-connecting-ip; rate limits key on it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      // Let session clean-up and similar work finish after the response is sent.
      ...(waitUntil ? { backgroundTasks: { handler: waitUntil } } : {}),
    },

    databaseHooks: {
      user: {
        create: {
          // A personal company on first sign-up, so every user has a tenant.
          // creatorRole (below) makes the user its admin.
          after: async (user) => {
            const company = await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email.split("@")[0]}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
            // Sign-up creates the first session BEFORE this hook runs, so the
            // session hook below found no company yet. Select it on that session.
            if (company) {
              await db
                .prepare(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ? AND "activeOrganizationId" IS NULL`)
                .bind(company.id, user.id)
                .run();
            }
          },
        },
      },
      session: {
        create: {
          // Every new session starts with a company selected: the user's
          // oldest membership. The choose-company page can change it.
          before: async (session) => {
            const [firstOrgId] = await listMembershipOrgIds(db, session.userId);
            return { data: { ...session, activeOrganizationId: firstOrgId ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signing keys for access tokens, published at /api/auth/jwks.
      // mcp() requires it: MCP access tokens are JWTs that /mcp can verify.
      // disableSettingJwtHeader: don't add a set-auth-jwt header to every
      // /get-session response; only the OAuth token endpoint issues tokens.
      jwt({ disableSettingJwtHeader: true }),

      // The OAuth 2.1 authorization server, set up for MCP. It is built on
      // oauthProvider(), so we never add oauthProvider() as well.
      mcp({
        // Tokens are issued for this resource only (RFC 8707), and it is
        // published as "resource" in /.well-known/oauth-protected-resource/mcp.
        resource: mcpResource(baseOrigin),
        // Step 16: least privilege. stockroom:read and stockroom:write are this
        // server's own scopes (src/scopes.ts), published in scopes_supported. A
        // client that asks for no scope gets all of these.
        scopes: ISSUED_SCOPES,
        // Where to send the browser when the user must sign in or consent.
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,

        // Already signed in when an app starts connecting? Always ask "Continue
        // as <email>, or use another account?". Without this, an app connecting
        // a second time (consent remembered, one company) goes straight through
        // with whoever is signed in in that browser, and no page is ever shown.
        // Better Auth asks only at the start of a connection, never right after
        // a fresh sign-in, and continues once the page posts selected: true.
        selectAccount: {
          page: PAGES.chooseAccount,
          shouldRedirect: async () => true,
        },

        // Choice 3: after sign-in, before consent, pick the company to connect.
        postLogin: {
          page: PAGES.chooseCompany,
          // Ask only when the user belongs to more than one company, and then
          // always ask: the session's current company may be left over from
          // something else, so it is never chosen silently.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const orgIds = await listMembershipOrgIds(db, user.id);
            if (orgIds.length <= 1) return false;
            if (!isContinuation) return true;
            // On the way back from the picker. The browser sends that request,
            // so it proves nothing: carry on only if the chosen company is
            // really one of theirs, otherwise show the picker again.
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            return !(active && orgIds.includes(active));
          },
          // The company this consent (and every token from it) is tied to.
          // It is re-checked against the membership table, never trusted from
          // the browser.
          consentReferenceId: async ({ user, session }) => {
            const orgIds = await listMembershipOrgIds(db, user.id);
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            if (active && orgIds.includes(active)) return active;
            if (orgIds.length === 1) return orgIds[0];
            throw new Error("Choose a company before connecting.");
          },
        },

        // Put that company in the access token, so /mcp knows which tenant the
        // request is for without asking the model. No company, no token.
        customAccessTokenClaims: ({ referenceId }) => {
          if (!referenceId) throw new Error("The token has no company.");
          return { [ORG_CLAIM]: referenceId };
        },

        // Choice 4: Dynamic Client Registration stays on as the fallback the
        // spec still allows, for clients without CIMD. "Unauthenticated"
        // because an AI app registers before anyone has signed in. The
        // registered client still needs a signed-in user's consent.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),

      // Client ID Metadata Documents: the preferred way under the 2026-07-28
      // spec. The client_id is an HTTPS URL; we fetch and validate the
      // document there with our own SSRF-safe fetcher (cimd-fetch.ts).
      // Installing it adds client_id_metadata_document_supported: true to the
      // discovery document.
      cimd({
        fetchClientMetadataResource: createCimdFetcher(),
        // The MCP 2026-07-28 profile: client_name and redirect_uris required.
        metadataProfile: "mcp-2026-07-28",
      }),

      // Companies (tenants), members and roles.
      organization({
        // Choice 2: whoever creates a company is its admin. The plugin's
        // default would be "owner"; we keep just two roles, member and admin.
        creatorRole: "admin",
        // An invitation (invite_member) may be accepted only by a signed-in
        // user whose email matches it AND is verified. The server sends no
        // email yet, so the operator verifies an invitee's address with
        // `npm run admin:verify-email` after confirming it out of band
        // (TENANCY.md, "Invitations").
        requireEmailVerificationOnInvitation: true,
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
