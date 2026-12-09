// npm run db:migrate              apply pending migrations
// npm run db:migrate -- --dry-run list what would run, change nothing
//
// Applies db/migrations/*.sql to the database in MIGRATION_DATABASE_URL, read
// from your git-ignored .env. Use Neon's DIRECT (not -pooler) string for the
// owner role: migrations need one real session for their transactions and lock.
import { Client } from "pg";
import { applyMigrations, planMigrations } from "./migrate-core.ts";
import { readMigrationDir, withVerifiedTls } from "./migration-files.ts";

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

if (url.includes("ep-example")) {
  console.error("MIGRATION_DATABASE_URL in .env is still the example. Paste your Neon branch's direct connection string.");
  process.exit(1);
}

const dryRun = process.argv.includes("--dry-run");
// Show where we are about to write, never the password.
const target = new URL(url);
console.log(`Database: ${target.hostname}${target.pathname}${dryRun ? "  (dry run: nothing will change)" : ""}`);

const migrations = await readMigrationDir();
const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 10_000 });
client.on("error", (err) => console.error("postgres client error:", err.message));
try {
  await client.connect();
} catch (err) {
  console.error(`Could not connect to ${target.hostname}: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

try {
  if (dryRun) {
    const { applied, pending } = await planMigrations(client, migrations);
    console.log(`${applied.length} applied, ${pending.length} pending.`);
    for (const m of pending) console.log(`  would apply ${m.version}_${m.name}.sql`);
  } else {
    const ran = await applyMigrations(client, migrations);
    for (const m of ran) console.log(`  applied ${m.version}_${m.name}.sql`);
    console.log(ran.length === 0 ? "Up to date: nothing to apply." : `Applied ${ran.length} migration(s).`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await client.end();
}
