import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrationDir } from "./scripts/migration-files.ts";
import { databaseUrl, testDatabaseName, testServerUrl } from "./test/postgres-config.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations here (in Node) and hand them to the tests, which
  // apply them to the test database before anything runs (test/apply-migrations.ts).
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, so the tests never need your .dev.vars and run
            // the same on any machine. Loopback http is allowed for the MCP resource.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The database test/global-setup.ts creates for THIS run inside
            // the step-06-test Neon branch. It overrides the DATABASE_URL in
            // .dev.vars, so a test can never reach your dev or step-06 branch.
            DATABASE_URL: databaseUrl(testDatabaseName()),
            // The test branch itself, for tests that need a database of their
            // own (the runner tests). Already checked by testServerUrl().
            TEST_SERVER_URL: testServerUrl(),
            // Don't hand the raw test URL to the Worker under test.
            TEST_DATABASE_URL: "",
            // The Neon migrations, so a test can check they were all applied.
            TEST_NEON_MIGRATIONS: await readMigrationDir(),
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // Every database test is a real round trip to Neon, and the runner tests
      // create and drop a database each, so allow more than the 5 s default.
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
