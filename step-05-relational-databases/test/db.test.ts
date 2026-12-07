import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { planMigrations } from "../scripts/migrate-core";
import { DatabaseUnavailableError, withDb } from "../src/db";

// withDb against the real test database that test/global-setup.ts made for
// this run inside the step-05-test Neon branch. No mocks: these are real round trips.

describe("withDb", () => {
  it("connects with the DATABASE_URL binding and runs a query", async () => {
    const rows = await withDb((db) => db.query<{ ok: number }>("SELECT 1 AS ok"));
    expect(rows).toEqual([{ ok: 1 }]);
  });

  it("passes values as parameters, never as SQL text", async () => {
    // If the value were pasted into the SQL, this would be a syntax error or worse.
    const sneaky = "1; DROP TABLE public.schema_migrations; --";
    const rows = await withDb((db) => db.query<{ v: string }>("SELECT $1::text AS v", [sneaky]));
    expect(rows[0]?.v).toBe(sneaky);
    const [table] = await withDb((db) =>
      db.query<{ exists: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists"),
    );
    expect(table?.exists).toBe(true);
  });

  it("closes the connection even when the work throws", async () => {
    const before = await openConnections();
    await expect(
      withDb(async (db) => {
        await db.query("SELECT 1");
        throw new Error("tool failed");
      }),
    ).rejects.toThrow("tool failed");
    // Only the connection openConnections() itself uses is left.
    expect(await openConnections()).toBe(before);
  });

  it("surfaces a bad SQL statement as an error from Postgres", async () => {
    // The reason this suite uses a real database: a mock would happily accept this.
    await expect(withDb((db) => db.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
  });

  it("reports an unreachable database as DatabaseUnavailableError, without the connection string", async () => {
    // Nothing listens on port 1, so the connection is refused at once.
    const url = "postgres://someone:hunter2@127.0.0.1:1/nowhere";
    const error = await withDb(async () => "unreachable", url).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(String((error as Error).message)).not.toContain("hunter2");
  });
});

describe("the test database", () => {
  it("has every migration in db/migrations applied, unchanged", async () => {
    const { Client } = await import("pg");
    const client = new Client({ connectionString: env.DATABASE_URL });
    // Every Client needs an error listener: in the Workers runtime the socket
    // can report its own close as an error, which crashes without one.
    client.on("error", () => {});
    await client.connect();
    try {
      const plan = await planMigrations(client, env.TEST_NEON_MIGRATIONS);
      expect(plan.pending).toEqual([]);
      expect(plan.applied.length).toBe(env.TEST_NEON_MIGRATIONS.length);
    } finally {
      await client.end();
    }
  });
});

/** Connections to this run's database, counted from a fresh connection. */
async function openConnections(): Promise<number> {
  const [row] = await withDb((db) =>
    db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()"),
  );
  return row?.n ?? 0;
}
