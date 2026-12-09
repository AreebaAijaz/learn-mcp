import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Every test file starts with Better Auth's tables in the test D1 database.
// applyD1Migrations skips migrations that are already applied.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
