// BETTER_AUTH_SECRET is a secret, so it is not in wrangler.jsonc. `wrangler
// types` adds it to Env only if it is in your .dev.vars; declaring it here as
// well keeps the typecheck working on a machine (or CI) without that file.
// Production: npx wrangler secret put BETTER_AUTH_SECRET
//
// There is no DATABASE_URL any more: the Worker reaches Neon only through the
// HYPERDRIVE binding in wrangler.jsonc, and holds no connection string itself.
declare namespace Cloudflare {
  interface Env {
    /** Signs cookies and OAuth queries, and encrypts the JWT signing keys. */
    BETTER_AUTH_SECRET: string;
    /**
     * "test" selects the deterministic test embedder (src/embedding.ts).
     * Set only by vitest.config.ts; never in wrangler.jsonc, so a deployed
     * Worker always embeds with bge-m3.
     */
    EMBEDDER?: "test";
    /**
     * Tests only: longer database connect and query limits, in milliseconds (src/db.ts).
     * Never in wrangler.jsonc, so a deployed Worker keeps 10 seconds.
     */
    TEST_DB_TIMEOUT_MS?: number;
    /**
     * Step 15, tests only: "test" makes webhook delivery use the pretend
     * Internet in src/webhook.ts (no real connections). Never in
     * wrangler.jsonc, so a deployed Worker always uses real fetch and DNS.
     */
    WEBHOOK_TRANSPORT?: "test";
  }
}
