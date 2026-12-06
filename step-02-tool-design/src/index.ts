import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built once, when the Worker starts. The handler holds no request data: it
// only knows the route and the factory. It calls createServer() for every
// request, so each request gets a fresh McpServer.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Export an object with fetch(), not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
