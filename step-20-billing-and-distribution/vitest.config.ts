import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readdir, readFile } from "node:fs/promises";
import { readMigrationDir } from "./scripts/migration-files.ts";
import { POLICY_SETS, readPolicySet } from "./scripts/policy-files.ts";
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
        // No remote bindings: the AI binding is never called for real, so the
        // tests need no network and no Cloudflare login. EMBEDDER below picks
        // the deterministic test embedder instead (src/embedder.ts).
        remoteBindings: false,
        miniflare: {
          // The Worker's HYPERDRIVE binding points at the database
          // test/global-setup.ts creates for THIS run inside the step-11-test
          // Neon branch, signed in as the connector role stockroom_app, exactly
          // as in production. It replaces the id in wrangler.jsonc and anything
          // in .env, so a test can never reach your dev or step-11 branch.
          // HYPERDRIVE_ENTERPRISE likewise points at this run's second
          // database, standing in for the enterprise company's own.
          hyperdrives: { HYPERDRIVE: hyperdriveUrl, HYPERDRIVE_ENTERPRISE: enterpriseUrl },
          // Step 16: the per-user tool-call limit is 120 a minute in production.
          // A test file that shares one signed-in user can make more calls than
          // that, so the tests raise it; security-audit.test.ts uses the
          // binding up to its limit and proves the 429.
          ratelimits: { MCP_RATE_LIMIT: { namespace_id: "1017", simple: { limit: 1000, period: 60 } } },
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
            // The offline embedder, in place of bge-m3 (src/embedding.ts).
            EMBEDDER: "test",
            // Step 15: webhook deliveries go to the pretend Internet in
            // src/webhook.ts, never to a real host.
            WEBHOOK_TRANSPORT: "test",
            // Step 20: Stripe without Stripe. Checkout sessions are made up
            // (src/stripe.ts, no network); the webhook secret is a test-only
            // value the billing tests sign their events with. None of these is
            // a real key, and nothing here ever reaches api.stripe.com.
            STRIPE_TRANSPORT: "test",
            STRIPE_SECRET_KEY: "sk_test_not-a-real-key",
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_not_a_real_secret_0123456789",
            STRIPE_PRICE_PRO: "price_testpro",
            STRIPE_PRICE_TEAM: "price_testteam",
            // The Worker's connect and query limits for the tests only (src/db.ts). Its
            // production 10 s assumes Hyperdrive's nearby pool; here it
            // connects straight to Neon, measured at up to 27 s when several
            // connections open together from a far-away machine.
            TEST_DB_TIMEOUT_MS: 60_000,
            // The sample policies and the question set, read here in Node,
            // because the Workers runtime has no file system.
            // (Through JSON, so the type is plain data, as a binding must be.)
            TEST_POLICIES: JSON.parse(JSON.stringify(Object.fromEntries(await Promise.all(POLICY_SETS.map(async (s) => [s, await readPolicySet(s)] as const))))),
            TEST_RETRIEVAL_SET: JSON.parse(await readFile("evals/retrieval.json", "utf8")),
            // Step 13: the Workflow's source, so a test can check its step
            // names are fixed strings (never Date.now() or a random value).
            TEST_WORKFLOW_SOURCE: await readFile("src/report-workflow.ts", "utf8"),
            // Step 16: every source file, for the checks that no file forwards
            // the user's token and none holds a secret.
            TEST_SOURCES: Object.fromEntries(
              await Promise.all(
                (await readdir("src")).filter((f) => f.endsWith(".ts")).map(async (f) => [f, await readFile(`src/${f}`, "utf8")] as const),
              ),
            ),
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts", "./test/capture-events.ts"],
      // Every database test is a real round trip to Neon, and the runner tests
      // create and drop a database each, so allow more than the 5 s default.
      // Measured from a machine far from the Neon region: about 1.4 s to
      // connect and 0.22 s per query, so one tool call (connect, BEGIN, set
      // the company, query, COMMIT) costs about 3 s, and a test that makes ten
      // of them needed more than the 30 s this step started with.
      testTimeout: 90_000,
      hookTimeout: 180_000,
    },
  };
});
