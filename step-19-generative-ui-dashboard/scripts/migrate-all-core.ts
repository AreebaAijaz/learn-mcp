// The logic behind `npm run db:migrate:all`, kept free of Node-only APIs so the
// tests can run it in the Workers runtime against real scratch databases.
//
// Every tenant database gets the SAME numbered migrations: the shared database
// and each dedicated one. A database that is behind is a bug waiting for the
// tool that needs the missing column, so this runs them all in one go, in a
// fixed order, and stops at the first failure so nothing runs on top of it.
import { applyMigrations, planMigrations, type Migration, type MigrationClient } from "./migrate-core.ts";

/** One tenant database to migrate: a label for the log and its owner URL. */
export interface MigrationTarget {
  name: string;
  url: string;
}

/**
 * The targets, from environment variables (your git-ignored .env):
 *   MIGRATION_DATABASE_URL            the shared database   → "shared"
 *   MIGRATION_DATABASE_URL_<NAME>     a dedicated database  → "<name>"
 * The shared database always comes first, then the others by name. No URL is
 * ever written to a file in the repo.
 */
export function migrationTargets(vars: Record<string, string | undefined>): MigrationTarget[] {
  const targets: MigrationTarget[] = [];
  for (const [key, value] of Object.entries(vars)) {
    const match = /^MIGRATION_DATABASE_URL(?:_([A-Z0-9_]{1,40}))?$/.exec(key);
    if (!match || !value) continue;
    if (value.includes("ep-example")) throw new Error(`${key} in .env is still the example. Paste the database's direct owner connection string.`);
    targets.push({ name: match[1] ? match[1].toLowerCase() : "shared", url: value });
  }
  if (!targets.some((t) => t.name === "shared")) throw new Error("MIGRATION_DATABASE_URL (the shared database) is not set in .env.");
  const hosts = new Set<string>();
  for (const t of targets) {
    const where = `${new URL(t.url).hostname}${new URL(t.url).pathname}`;
    if (hosts.has(where)) throw new Error(`Two targets point at the same database (${where}). Each tenant database must be listed once.`);
    hosts.add(where);
  }
  return targets.sort((a, b) => (a.name === "shared" ? -1 : b.name === "shared" ? 1 : a.name.localeCompare(b.name)));
}

export interface TargetResult {
  name: string;
  applied: string[];
  /** The newest migration version in the database afterwards (or, in a dry run, now). */
  version: string | null;
  pending: string[];
}

/**
 * Migrates each target in order with the same runner as `npm run db:migrate`
 * (one lock and one transaction per file). Throws, naming the target, at the
 * first failure: the targets after it are left untouched.
 */
export async function migrateAll(
  targets: MigrationTarget[],
  migrations: Migration[],
  open: (url: string) => Promise<MigrationClient & { end(): Promise<void> }>,
  options: { dryRun?: boolean } = {},
): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  for (const target of targets) {
    const client = await open(target.url);
    try {
      const label = (m: Migration) => `${m.version}_${m.name}.sql`;
      if (options.dryRun) {
        const { applied, pending } = await planMigrations(client, migrations);
        results.push({ name: target.name, applied: [], version: applied.at(-1)?.version ?? null, pending: pending.map(label) });
      } else {
        const ran = await applyMigrations(client, migrations);
        const { applied } = await planMigrations(client, migrations);
        results.push({ name: target.name, applied: ran.map(label), version: applied.at(-1)?.version ?? null, pending: [] });
      }
    } catch (err) {
      throw new Error(`Migrating "${target.name}" failed, so the databases after it were not touched: ${err instanceof Error ? err.message : err}`);
    } finally {
      await client.end();
    }
  }
  return results;
}
