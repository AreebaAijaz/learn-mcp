import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrationDir } from "./scripts/migration-files.ts";
import { connectorUrl, databaseUrl, enterpriseDatabaseName, testDatabaseName, testServerUrl } from "./test/postgres-config.ts";

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read the D1 migrations here (in Node) and hand them to the tests, which
  // apply them to the test database before anything runs (test/apply-migrations.ts).
  const migrations = await readD1Migrations("./migrations");
  // Wrangler refuses a Hyperdrive binding with no local database before the
  // miniflare override below is applied, so name the same test database here
  // too. Set in this process only, it wins over any value in your .env, so the
  // tests can never reach the dev branch that .env names.
  const hyperdriveUrl = connectorUrl(testDatabaseName());
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = hyperdriveUrl;
  // The same for the enterprise company's own database (a second test database).
  const enterpriseUrl = connectorUrl(enterpriseDatabaseName());
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = enterpriseUrl;
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // The Worker's HYPERDRIVE binding points at the database
          // test/global-setup.ts creates for THIS run inside the step-07-test
          // Neon branch, signed in as the connector role stockroom_app, exactly
          // as in production. It replaces the id in wrangler.jsonc and anything
          // in .env, so a test can never reach your dev or step-07 branch.
          // HYPERDRIVE_ENTERPRISE likewise points at this run's second
          // database, standing in for the enterprise company's own.
          hyperdrives: { HYPERDRIVE: hyperdriveUrl, HYPERDRIVE_ENTERPRISE: enterpriseUrl },
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, so the tests never need your .dev.vars and run
            // the same on any machine. Loopback http is allowed for the MCP resource.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The same database as the OWNER role, for test fixtures only
            // (seeding companies, checking constraints, reading pg_roles). The
            // Worker's code never sees this binding.
            TEST_OWNER_DATABASE_URL: databaseUrl(testDatabaseName()),
            // The enterprise test database as the owner, for fixtures only.
            TEST_ENTERPRISE_OWNER_DATABASE_URL: databaseUrl(enterpriseDatabaseName()),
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
