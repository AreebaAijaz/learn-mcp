// npm run tenant:set -- --org <orgId> --tier dedicated --database HYPERDRIVE_ENTERPRISE
// npm run tenant:set -- --org <orgId> --tier shared
//
// The operator's way to move a company between isolation tiers (TENANCY.md).
// Writes the tenant catalog in the SHARED database (MIGRATION_DATABASE_URL in
// your git-ignored .env) as the owner role. Put an enterprise company on its
// tier BEFORE it has any data, then seed it with
//   npm run db:seed -- --org <orgId> --database enterprise
import { Client } from "pg";
import { withVerifiedTls } from "./migration-files.ts";
import { setTenantTier } from "./tenant-core.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const url = process.env.MIGRATION_DATABASE_URL;
const orgId = arg("--org");
const tier = arg("--tier");
const binding = arg("--database");
if (!url || !orgId || (tier !== "shared" && tier !== "dedicated")) {
  console.error(
    !url
      ? "MIGRATION_DATABASE_URL (the shared database) is not set in .env."
      : "Usage: npm run tenant:set -- --org <orgId> --tier dedicated --database HYPERDRIVE_ENTERPRISE  (or --tier shared)",
  );
  process.exit(1);
}

console.log(`Catalog: ${new URL(url).hostname}${new URL(url).pathname}`);
const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 20_000 });
client.on("error", (err) => console.error("postgres client error:", err.message));
await client.connect();
try {
  await client.query("BEGIN");
  console.log(await setTenantTier(client, orgId, tier, binding));
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await client.end();
}
