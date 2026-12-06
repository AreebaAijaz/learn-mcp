import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

/**
 * Builds the /mcp handler. It holds no request data: only the route and the
 * factory, which it calls for every request, so each request gets a fresh
 * McpServer.
 *
 * handler.notify publishes change events to the subscriptions/listen streams
 * open on THIS handler. The tools call it after a note is created or deleted,
 * so a client that is listening re-fetches resources/list. The arrow function
 * runs later (per request), by which time `handler` exists.
 */
export function createNotesHandler(): StatelessMcpHandler {
  // The type is written out because handler is used inside its own initializer.
  const handler: StatelessMcpHandler = createMcpHandler(
    () => createServer({ onNotesChanged: () => handler.notify.resourcesChanged() }),
    { route: "/mcp" },
  );
  return handler;
}
