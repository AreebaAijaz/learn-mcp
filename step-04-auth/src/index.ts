import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { AUTH_BASE_PATH } from "./auth";
import { getAuth } from "./auth-instance";
import { createNotesHandler } from "./handler";
import { renderPage } from "./pages";

// Built once, when the Worker starts (see handler.ts for why that is safe).
const handler = createNotesHandler();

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
 *   /mcp             the MCP server (token required from the next prompt on)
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

  if (pathname === "/mcp") return handler(request, env, ctx);

  return new Response("Not found", { status: 404 });
}

// Export an object with fetch(), not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return route(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
