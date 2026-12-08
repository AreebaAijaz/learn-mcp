// npm run db:migrate:all              apply pending migrations to EVERY tenant database
// npm run db:migrate:all -- --dry-run  list what would run on each, change nothing
//
// Reads the targets from your git-ignored .env:
//   MIGRATION_DATABASE_URL             the shared database (the step-09 branch)
//   MIGRATION_DATABASE_URL_ENTERPRISE  the enterprise company's own database
// (one MIGRATION_DATABASE_URL_<NAME> per dedicated database). Use each one's
// DIRECT (not -pooler) string for the owner role, as for db:migrate.
import { Client } from "pg";
import { migrateAll, migrationTargets } from "./migrate-all-core.ts";
import { readMigrationDir, withVerifiedTls } from "./migration-files.ts";

const dryRun = process.argv.includes("--dry-run");

let targets;
try {
  targets = migrationTargets(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

// Show where we are about to write, never a password.
for (const t of targets) {
  const u = new URL(t.url);
  console.log(`${t.name}: ${u.hostname}${u.pathname}`);
}
if (dryRun) console.log("(dry run: nothing will change)");

try {
  const results = await migrateAll(
    targets,
    await readMigrationDir(),
    async (url) => {
      const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 10_000 });
      client.on("error", (err) => console.error("postgres client error:", err.message));
      await client.connect();
      return client;
    },
    { dryRun },
  );
  for (const r of results) {
    const did = dryRun
      ? `${r.pending.length} pending${r.pending.length ? `: ${r.pending.join(", ")}` : ""}`
      : `${r.applied.length} applied${r.applied.length ? `: ${r.applied.join(", ")}` : ""}`;
    console.log(`${r.name}: ${did}; at version ${r.version ?? "none"}`);
  }
  const versions = new Set(results.map((r) => r.version));
  if (!dryRun && versions.size > 1) {
    console.error("The databases ended at different versions. Check the output above.");
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
