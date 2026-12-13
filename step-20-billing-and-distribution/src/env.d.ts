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
    /**
     * Step 20: Stripe, TEST MODE ONLY (src/stripe.ts refuses any other key).
     * Secrets, set with `npx wrangler secret put <NAME>`; never in a file.
     */
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    /** The test-mode price IDs (price_...) for the Pro and Team plans. */
    STRIPE_PRICE_PRO?: string;
    STRIPE_PRICE_TEAM?: string;
    /**
     * Step 20, tests only: "test" makes createCheckoutSession return a
     * made-up session without calling Stripe. Never in wrangler.jsonc.
     */
    STRIPE_TRANSPORT?: "test";
    /**
     * Optional, for a live test only: a LOWER monthly limit for the Free plan
     * than public.plans holds (e.g. `wrangler deploy --var FREE_PLAN_UNITS:8`).
     * Never set in wrangler.jsonc. Unset, invalid or not lower: ignored.
     */
    FREE_PLAN_UNITS?: string;
  }
}
