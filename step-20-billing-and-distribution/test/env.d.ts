import type { D1Migration } from "cloudflare:test";
import type { Migration } from "../scripts/migrate-core.ts";
import type { PolicyFile } from "../scripts/embed-core.ts";
import type { EvalSet } from "../scripts/eval-core.ts";
import type { PolicySet } from "../scripts/policy-files.ts";

// The test-only bindings vitest.config.ts adds.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The step-11-test Neon branch (direct endpoint), for making throwaway databases. */
      TEST_SERVER_URL: string;
      /** This run's database as the OWNER role, for fixtures only. The Worker uses HYPERDRIVE. */
      TEST_OWNER_DATABASE_URL: string;
      /** This run's enterprise database (HYPERDRIVE_ENTERPRISE) as the OWNER role, for fixtures only. */
      TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
      /** db/migrations/*.sql, read in Node by vitest.config.ts. */
      TEST_NEON_MIGRATIONS: Migration[];
      /** policies/<set>/*.md, read in Node by vitest.config.ts. */
      TEST_POLICIES: Record<PolicySet, PolicyFile[]>;
      /** evals/retrieval.json. */
      TEST_RETRIEVAL_SET: EvalSet;
      /** src/report-workflow.ts as text, for the fixed-step-names check (step 13). */
      TEST_WORKFLOW_SOURCE: string;
      /** Step 16: every src/*.ts file as text, keyed by file name, for the source checks (no token passthrough, no secrets). */
      TEST_SOURCES: Record<string, string>;
    }
  }
}
