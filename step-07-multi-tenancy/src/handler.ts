import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { identityFromAuthInfo } from "./identity";
import { createServer } from "./server";

/**
 * Builds the /mcp handler. It holds no request data: only the route and the
 * factory, which it calls for every request, so each request gets a fresh
 * McpServer.
 *
 * The factory receives this request's authInfo, which index.ts fills in after
 * verifying the token and looking up the role (handler.fetch(request,
 * { authInfo })). The identity inside it is handed to createServer, so every
 * tool handler of THIS request sees THIS caller, and nothing else.
 */
export function createSalesHandler(): StatelessMcpHandler {
  return createMcpHandler((ctx) => createServer({ identity: identityFromAuthInfo(ctx.authInfo) }), { route: "/mcp" });
}
