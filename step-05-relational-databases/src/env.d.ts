// DATABASE_URL is a secret, so it is not in wrangler.jsonc. `wrangler types`
// adds it to Env only if it is in your .dev.vars; declaring it here as well
// keeps the typecheck working on a machine (or CI) without that file.
// Production: npx wrangler secret put DATABASE_URL
declare namespace Cloudflare {
  interface Env {
    /** Neon's POOLED connection string for this step's branch. */
    DATABASE_URL: string;
  }
}
