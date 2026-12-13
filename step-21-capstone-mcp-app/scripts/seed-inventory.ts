// npm run db:seed:inventory                         seed BOTH sample companies
// npm run db:seed:inventory -- --org <orgId> --dataset a|b   seed one company
//
// Loads Stockroom Inventory's sample data (scripts/seed-inventory-core.ts) into
// the SHARED database, from MIGRATION_DATABASE_URL in your git-ignored .env (the
// owner's direct string, as for db:migrate). Each company is seeded in its own
// transaction: all or nothing. A company that already has inventory data, or
// that the tenant catalog places in a dedicated database, is refused.
import { Client } from "pg";
import { withVerifiedTls } from "./migration-files.ts";
import { DATASETS, SAMPLE_COMPANIES, seedInventory } from "./seed-inventory-core.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Copy .env.example to .env.");
  process.exit(1);
}

const org = arg("--org");
const dataset = arg("--dataset");
let targets = SAMPLE_COMPANIES;
if (org || dataset) {
  if (!org || (dataset !== "a" && dataset !== "b")) {
    console.error("Usage: npm run db:seed:inventory -- --org <orgId> --dataset a|b");
    process.exit(1);
  }
  targets = [{ orgId: org, dataset }];
}

console.log(`Database: ${new URL(url).hostname}`);
const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 20_000 });
client.on("error", (err) => console.error("postgres client error:", err.message));
await client.connect();
try {
  for (const t of targets) {
    console.log(`Company ${t.orgId}: ${DATASETS[t.dataset].label}`);
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [t.orgId]);
      const tier = await client.query("SELECT tier FROM public.tenants WHERE org_id = $1", [t.orgId]);
      if (tier.rows[0]?.tier === "dedicated") throw new Error("This company is on the dedicated tier; Stockroom Inventory serves shared-tier companies only.");
      const counts = await seedInventory(client, t.orgId, DATASETS[t.dataset]);
      await client.query("COMMIT");
      for (const [table, n] of Object.entries(counts)) console.log(`  ${table}: ${n} rows`);
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`  skipped: ${err instanceof Error ? err.message : err}`);
      process.exitCode = 1;
    }
  }
} finally {
  await client.end();
}
