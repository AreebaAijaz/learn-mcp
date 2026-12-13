import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { tenantFromAuthInfo } from "./tenant";
import { createServer } from "./server";

/**
 * Builds the /mcp handler. It holds no request data: only the route and the
 * factory, which it calls for every request, so each request gets a fresh
 * McpServer.
 *
 * The factory receives this request's authInfo, which index.ts fills in after
 * verifying the token and resolving the tenant (handler.fetch(request,
 * { authInfo })). The tenant context inside it is handed to createServer, so
 * every tool handler of THIS request sees THIS caller, and nothing else.
 */
export function createInventoryHandler(): StatelessMcpHandler {
  return createMcpHandler((ctx) => createServer({ tenant: tenantFromAuthInfo(ctx.authInfo) }), { route: "/mcp" });
}
