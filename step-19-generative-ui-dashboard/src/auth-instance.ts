// The Worker's bindings and waitUntil, readable at module level without
// holding any request data.
import { env, waitUntil } from "cloudflare:workers";
import { createAuth, mcpResource, type Auth } from "./auth";

/** The MCP endpoint's canonical URL for this deployment (the token audience). */
export const MCP_RESOURCE = mcpResource(env.BETTER_AUTH_URL);

/**
 * The Better Auth instance, built on first use and reused by the requests this
 * isolate serves. It holds no user data (that is all in D1), so reuse is safe;
 * the CIMD plugin's in-memory cache of client documents is only a cache.
 */
let instance: Auth | undefined;
export function getAuth(): Auth {
  instance ??= createAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    db: env.AUTH_DB,
    waitUntil,
  });
  return instance;
}
