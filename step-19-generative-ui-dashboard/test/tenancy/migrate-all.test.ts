import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateAll, migrationTargets } from "../../scripts/migrate-all-core";
import { parseMigrationFile } from "../../scripts/migrate-core";
import { scratchDatabase, type ScratchDatabase } from "../helpers/postgres";

// Prompt 4: the same numbered migrations reach every tenant database, by
// script, so no database is ever left behind (practice question 6).

// Each test migrates two fresh databases from nothing, more than once.
vi.setConfig({ testTimeout: 240_000 });

const open = async (url: string) => {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 20_000 });
  client.on("error", () => {});
  await client.connect();
  return client;
};

const made: ScratchDatabase[] = [];
afterEach(async () => {
  while (made.length) await made.pop()!.drop();
});
async function twoDatabases(): Promise<[ScratchDatabase, ScratchDatabase]> {
  const pair = [await scratchDatabase(), await scratchDatabase()] as [ScratchDatabase, ScratchDatabase];
  made.push(...pair);
  return pair;
}

describe("migrationTargets", () => {
  const shared = "postgresql://o:p@ep-shared-1.example.neon.tech/neondb";
  const ent = "postgresql://o:p@ep-ent-2.example.neon.tech/neondb";

  it("puts the shared database first, then each dedicated one by name", () => {
    const targets = migrationTargets({ MIGRATION_DATABASE_URL_ENTERPRISE: ent, MIGRATION_DATABASE_URL: shared, OTHER: "x" });
    expect(targets).toEqual([
      { name: "shared", url: shared },
      { name: "enterprise", url: ent },
    ]);
  });

  it("refuses a run without the shared database, a leftover example, or one database listed twice", () => {
    expect(() => migrationTargets({ MIGRATION_DATABASE_URL_ENTERPRISE: ent })).toThrow(/shared database/);
    expect(() => migrationTargets({ MIGRATION_DATABASE_URL: "postgresql://u:p@ep-example.region.aws.neon.tech/neondb" })).toThrow(/example/);
    expect(() => migrationTargets({ MIGRATION_DATABASE_URL: shared, MIGRATION_DATABASE_URL_COPY: shared })).toThrow(/same database/);
  });
});

describe("migrateAll", () => {
  it("brings every tenant database to the same version, and a second run changes nothing", async () => {
    const [a, b] = await twoDatabases();
    const targets = [
      { name: "shared", url: a.url },
      { name: "enterprise", url: b.url },
    ];
    const first = await migrateAll(targets, env.TEST_NEON_MIGRATIONS, open);
    const newest = env.TEST_NEON_MIGRATIONS.at(-1)!.version;
    expect(first.map((r) => r.version)).toEqual([newest, newest]);
    expect(first[0]!.applied).toHaveLength(env.TEST_NEON_MIGRATIONS.length);
    expect(first[1]!.applied).toHaveLength(env.TEST_NEON_MIGRATIONS.length);

    const again = await migrateAll(targets, env.TEST_NEON_MIGRATIONS, open);
    expect(again.every((r) => r.applied.length === 0)).toBe(true);
    const dry = await migrateAll(targets, env.TEST_NEON_MIGRATIONS, open, { dryRun: true });
    expect(dry.every((r) => r.pending.length === 0 && r.version === newest)).toBe(true);
  });

  it("stops at the first database that fails and leaves the rest untouched", async () => {
    const [a, b] = await twoDatabases();
    const migrations = [
      parseMigrationFile("0001_ok.sql", "CREATE TABLE public.migrate_all_probe (x int);"),
      parseMigrationFile("0002_broken.sql", "SELEC 1;"),
    ];
    await expect(
      migrateAll(
        [
          { name: "shared", url: a.url },
          { name: "enterprise", url: b.url },
        ],
        migrations,
        open,
      ),
    ).rejects.toThrow(/"shared" failed/);
    const { rows } = await b.client.query<{ t: string | null }>("SELECT to_regclass('public.migrate_all_probe')::text AS t");
    expect(rows[0]!.t).toBeNull();
  });
});
