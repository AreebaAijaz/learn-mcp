// npm run db:seed -- --org <your orgId>
// npm run db:seed -- --org <orgId> --database enterprise
//
// Copies the demo company's sample sales into your own company, so your
// signed-in account sees data. Get your orgId from the whoami tool (connect to
// this step's server and ask "who am I?"). Uses MIGRATION_DATABASE_URL from
// your git-ignored .env, so it seeds whichever branch that points at. With
// --database <name> it seeds that dedicated database instead
// (MIGRATION_DATABASE_URL_<NAME>): seed a company in the database the tenant
// catalog sends it to, or the server won't see the rows.
import { Client } from "pg";
import { withVerifiedTls } from "./migration-files.ts";
import { copyDemoCompany } from "./seed-core.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const database = arg("--database");
if (database !== undefined && !/^[a-z0-9_]{1,40}$/.test(database)) {
  console.error("--database must be a name like enterprise (for MIGRATION_DATABASE_URL_ENTERPRISE).");
  process.exit(1);
}
const urlVar = database ? `MIGRATION_DATABASE_URL_${database.toUpperCase()}` : "MIGRATION_DATABASE_URL";
const url = process.env[urlVar];
const orgId = arg("--org");
if (!url || !orgId) {
  console.error(!url ? `${urlVar} is not set. Copy .env.example to .env.` : "Usage: npm run db:seed -- --org <your orgId> [--database enterprise]");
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
