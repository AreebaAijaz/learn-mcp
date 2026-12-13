import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { AUTH_BASE_PATH } from "./auth";
import { RESOURCE_SCOPES, SCOPES } from "./scopes";
import { checkTokenClaims, TOKEN_REFUSALS } from "./token-check";
import { getAuth, MCP_RESOURCE } from "./auth-instance";
import { createSalesHandler } from "./handler";
import { handleEventsBatch, isEventsQueue } from "./event-publisher";
import { handleQueueBatch } from "./import-consumer";
import { resolveTenant, tenantObjectName, toAuthInfo } from "./tenant";
import { renderPage } from "./pages";
import { handleBillingDone, handleStripeWebhook, handleUpgradeLink } from "./billing";

// The UserState Durable Object class must be exported from the Worker's main
// module so Cloudflare can create its instances (wrangler.jsonc binds it as
// USER_STATE). The /mcp handler below stays stateless; tools reach a user's
// object through userStateFor(tenant).
export { UserState } from "./user-state";
// Step 13: the GenerateSalesReport Workflow class, likewise exported from the
// main module (wrangler.jsonc binds it as SALES_REPORT). It runs in this same
// Worker, so it shares the tenant router, db.ts and the membership check.
export { GenerateSalesReport } from "./report-workflow";
// Step 15: the EventHub Durable Object (one per company: event webhook
// subscriptions and the last threshold sent per month), bound as EVENT_HUB.
export { EventHub } from "./event-hub";
// Step 20: the UsageMeter Durable Object (one per company: the monthly usage
// count the plan check reads on every tool call), bound as USAGE_METER.
export { UsageMeter } from "./usage";

// Built once, when the Worker starts (see handler.ts for why that is safe).
const handler = createSalesHandler();

/** Where clients find out how to sign in (RFC 9728). Named in every 401. */
const RESOURCE_METADATA_URL = `${new URL(MCP_RESOURCE).origin}/.well-known/oauth-protected-resource/mcp`;

/** Step 16: this server's issuer, for our own second check of every token. */
const ISSUER = `${new URL(MCP_RESOURCE).origin}${AUTH_BASE_PATH}`;

/** A JSON-RPC error response, the shape MCP clients expect from /mcp. */
/** Step 16: the MCP_RATE_LIMIT binding's window (wrangler.jsonc: 120 tool calls per 60 s per user). */
export const RATE_LIMIT_PERIOD_SECONDS = 60;
export const RATE_LIMITED = "Too many tool calls from this user in the last minute. Wait a minute, then try again.";

function mcpError(status: 401 | 403 | 429 | 503, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status, headers });
}

/**
 * /mcp behind the token check. requireMcpAuth (from @better-auth/mcp), on
 * EVERY method (POST, GET streams, DELETE):
 *   - no token, or a bad one: answers 401 with
 *       WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"
 *     which is what makes Claude and ChatGPT start the sign-in flow;
 *   - otherwise checks the signature (our own keys, read in-process), the
 *     issuer, the expiry, and the audience: the token must have been issued
 *     for MCP_RESOURCE, so a token meant for another server is refused.
 * Only then does our callback run, with the verified claims.
 */
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp(env: Env): (request: Request) => Promise<Response> {
  protectedMcp ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      // Step 16, defence in depth: our own check of issuer, audience (this
      // server's /mcp only) and expiry, on top of requireMcpAuth's.
      const checked = checkTokenClaims(claims, { issuer: ISSUER, audience: MCP_RESOURCE });
      if (!checked.ok) {
        const message = TOKEN_REFUSALS[checked.reason];
        return mcpError(401, message, {
          "WWW-Authenticate": `Bearer error="invalid_token", error_description="${message}", resource_metadata="${RESOURCE_METADATA_URL}"`,
        });
      }
      // Whose request this is: user and company from the token, role from
      // D1 and tier from the tenant router, all resolved now, once.
      const result = await resolveTenant(env.AUTH_DB, claims);
      if (!result.ok) {
        return result.status === 401
          ? mcpError(401, result.message, {
              "WWW-Authenticate": `Bearer error="invalid_token", error_description="${result.message}", resource_metadata="${RESOURCE_METADATA_URL}"`,
            })
          : mcpError(result.status, result.message);
      }
      // Step 16: a per-user limit on tool calls (Cloudflare's rate limiting
      // binding, keyed by company and user from the token, never by input).
      // Listing tools or reading a task doesn't count; calling a tool does.
      if (request.headers.get("mcp-method") === "tools/call") {
        const { success } = await env.MCP_RATE_LIMIT.limit({ key: tenantObjectName(result.tenant) });
        if (!success) return mcpError(429, RATE_LIMITED, { "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS) });
      }
      // "Bearer <token>" (or "DPoP <token>"): keep just the token.
      // The token goes no further than this request's AuthInfo: nothing in the
      // server forwards it to another service (no token passthrough).
      const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
      const authInfo = toAuthInfo(token, claims, result.tenant, MCP_RESOURCE);
      // The scopes ride on the tenant, for handlers the SDK's per-tool check
      // doesn't cover (tasks/update, tasks/cancel).
      const tenant = { ...result.tenant, scopes: authInfo.scopes };
      return handler.fetch(request, { authInfo: { ...authInfo, extra: { tenant } } });
    },
    {
      resource: MCP_RESOURCE,
      // Step 16: nothing on /mcp works without read access; a token without it
      // gets 403 insufficient_scope naming the scope to ask for. The 401
      // challenge names both scopes, so a client asks for them at sign-in.
      requiredScopes: [SCOPES.read],
      challengeScopes: RESOURCE_SCOPES,
    },
  );
  return protectedMcp;
}

/**
 * A small hand-written router (choice 6). Paths, in the order they're checked:
 *
 *   /.well-known/*   discovery documents, answered by Better Auth:
 *                      /.well-known/oauth-protected-resource/mcp     (RFC 9728, from mcp())
 *                      /.well-known/oauth-authorization-server/api/auth (RFC 8414, from the issuer)
 *                    plus the bare /.well-known/oauth-authorization-server for
 *                    clients that only look at the root
 *   /api/auth/*      Better Auth: sign-in, OAuth authorize/token/register, jwks, companies
 *   /sign-in, /choose-company, /consent   the pages of the sign-in flow
 *   /stripe/webhook  step 20: Stripe's events, verified by signature (no token)
 *   /billing/upgrade step 20: a sealed upgrade link, opened in a browser, that
 *                    redirects an owner or admin to Stripe Checkout
 *   /billing/done    step 20: where Stripe sends the browser back
 *   /mcp             the MCP server: a valid token on every request
 */
async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/.well-known/oauth-authorization-server") {
    return oauthProviderAuthServerMetadata(getAuth())(request);
  }
  if (pathname.startsWith("/.well-known/") || pathname === AUTH_BASE_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
    return getAuth().handler(request);
  }

  // Step 20: billing. The webhook carries no user token: Stripe's signature
  // over the raw body is what proves it, checked before anything is parsed.
  if (pathname === "/stripe/webhook") return handleStripeWebhook(request);
  if (pathname === "/billing/upgrade" && request.method === "GET") return handleUpgradeLink(request);
  if (pathname === "/billing/done" && request.method === "GET") return handleBillingDone(request);

  if (request.method === "GET") {
    const page = renderPage(pathname);
    if (page) return page;
  }

  if (pathname === "/mcp") {
    // A browser's CORS preflight carries no token by design and returns no
    // data, so it goes straight to the handler (which answers with CORS headers).
    if (request.method === "OPTIONS") return handler(request, env, ctx);
    return getProtectedMcp(env)(request);
  }

  return new Response("Not found", { status: 404 });
}

// Export an object with fetch(), not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return route(request, env, ctx);
  },
  // Step 12: the consumer of the order-imports queue and of its dead-letter
  // queue (wrangler.jsonc). Same Worker as /mcp, so it shares the tenant
  // router, the database module and the membership check.
  // Step 15: also the consumer of the events queue and its dead-letter queue
  // (src/event-publisher.ts), routed by the queue each batch came from.
  queue(batch) {
    return isEventsQueue(batch.queue) ? handleEventsBatch(batch) : handleQueueBatch(batch);
  },
} satisfies ExportedHandler<Env>;
