// DATABASE_URL and BETTER_AUTH_SECRET are secrets, so they are not in
// wrangler.jsonc. `wrangler types` adds them to Env only if they are in your
// .dev.vars; declaring them here as well keeps the typecheck working on a
// machine (or CI) without that file.
// Production: npx wrangler secret put DATABASE_URL (and BETTER_AUTH_SECRET)
declare namespace Cloudflare {
  interface Env {
    /** Neon's POOLED connection string for this step's branch. */
    DATABASE_URL: string;
    /** Signs cookies and OAuth queries, and encrypts the JWT signing keys. */
    BETTER_AUTH_SECRET: string;
  }
}
