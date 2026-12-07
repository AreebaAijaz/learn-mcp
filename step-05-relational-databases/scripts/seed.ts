// npm run db:seed -- --org <your orgId>
//
// Copies the demo company's sample sales into your own company, so your
// signed-in account sees data. Get your orgId from the whoami tool (connect to
// this step's server and ask "who am I?"). Uses MIGRATION_DATABASE_URL from
// your git-ignored .env, so it seeds whichever branch that points at.
import { Client } from "pg";
import { withVerifiedTls } from "./migration-files.ts";
import { copyDemoCompany } from "./seed-core.ts";

const url = process.env.MIGRATION_DATABASE_URL;
const orgIndex = process.argv.indexOf("--org");
const orgId = orgIndex > -1 ? process.argv[orgIndex + 1] : undefined;
if (!url || !orgId) {
  console.error(!url ? "MIGRATION_DATABASE_URL is not set. Copy .env.example to .env." : "Usage: npm run db:seed -- --org <your orgId>");
  process.exit(1);
}

console.log(`Database: ${new URL(url).hostname}  Company: ${orgId}`);
const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 20_000 });
client.on("error", (err) => console.error("postgres client error:", err.message));
await client.connect();
try {
  // All or nothing: a failure part-way leaves the company exactly as it was.
  await client.query("BEGIN");
  const counts = await copyDemoCompany(client, orgId);
  await client.query("COMMIT");
  for (const [table, n] of Object.entries(counts)) console.log(`  ${table}: ${n} rows`);
  console.log("Done. Your company now has the sample sales data.");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await client.end();
}
