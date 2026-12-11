import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { AUTH_BASE_PATH } from "./auth";
import { getAuth, MCP_RESOURCE } from "./auth-instance";
import { createSalesHandler } from "./handler";
import { handleEventsBatch, isEventsQueue } from "./event-publisher";
import { handleQueueBatch } from "./import-consumer";
import { resolveTenant, toAuthInfo } from "./tenant";
import { renderPage } from "./pages";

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

// Built once, when the Worker starts (see handler.ts for why that is safe).
const handler = createSalesHandler();

/** Where clients find out how to sign in (RFC 9728). Named in every 401. */
const RESOURCE_METADATA_URL = `${new URL(MCP_RESOURCE).origin}/.well-known/oauth-protected-resource/mcp`;

/** A JSON-RPC error response, the shape MCP clients expect from /mcp. */
function mcpError(status: 401 | 403 | 503, message: string, headers: Record<string, string> = {}): Response {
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
      // "Bearer <token>" (or "DPoP <token>"): keep just the token.
      const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
      return handler.fetch(request, { authInfo: toAuthInfo(token, claims, result.tenant, MCP_RESOURCE) });
    },
    { resource: MCP_RESOURCE },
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
