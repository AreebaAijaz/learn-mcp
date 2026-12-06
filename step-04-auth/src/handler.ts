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
 *
 * handler.notify publishes change events to the subscriptions/listen streams
 * open on THIS handler. The tools call it after a note is created or deleted,
 * so a client that is listening re-fetches resources/list. The arrow function
 * runs later (per request), by which time `handler` exists.
 */
export function createNotesHandler(): StatelessMcpHandler {
  // The type is written out because handler is used inside its own initializer.
  const handler: StatelessMcpHandler = createMcpHandler(
    (ctx) =>
      createServer({
        identity: identityFromAuthInfo(ctx.authInfo),
        onNotesChanged: () => handler.notify.resourcesChanged(),
      }),
    { route: "/mcp" },
  );
  return handler;
}
