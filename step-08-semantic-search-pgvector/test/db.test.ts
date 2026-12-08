import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { planMigrations } from "../scripts/migrate-core";
import { DatabaseUnavailableError, forTenant } from "../src/db";

// forTenant against the real test database that test/global-setup.ts made for
// this run inside the step-08-test Neon branch. No mocks: these are real round trips.

const DEMO = { orgId: "org_demo", database: "HYPERDRIVE" } as const;

describe("forTenant", () => {
  it("connects through the HYPERDRIVE binding, as the connector role, with the company set", async () => {
    const rows = await forTenant(DEMO, (db) =>
      db.query<{ ok: number; role: string; tenant: string }>(
        "SELECT 1 AS ok, current_user AS role, current_setting('app.tenant_id', true) AS tenant",
      ),
    );
    expect(rows).toEqual([{ ok: 1, role: "stockroom_app", tenant: "org_demo" }]);
  });

  it("passes values as parameters, never as SQL text", async () => {
    // If the value were pasted into the SQL, this would be a syntax error or worse.
    const sneaky = "1; DROP TABLE public.orders; --";
    const rows = await forTenant(DEMO, (db) => db.query<{ v: string }>("SELECT $1::text AS v", [sneaky]));
    expect(rows[0]?.v).toBe(sneaky);
    const [table] = await forTenant(DEMO, (db) =>
      db.query<{ exists: boolean }>("SELECT to_regclass('public.orders') IS NOT NULL AS exists"),
    );
    expect(table?.exists).toBe(true);
  });

  it("refuses a missing or malformed company before it connects", async () => {
    await expect(forTenant({ orgId: "", database: "HYPERDRIVE" }, (db) => db.query("SELECT 1"))).rejects.toThrow(/verified company/);
    await expect(forTenant({ orgId: "x'; DROP TABLE orders; --", database: "HYPERDRIVE" }, (db) => db.query("SELECT 1"))).rejects.toThrow(/verified company/);
  });

  it("opens a READ ONLY transaction when asked, so a write is refused", async () => {
    const error = await forTenant(DEMO, (db) => db.query("INSERT INTO order_counters (org_id, last_number) VALUES ('org_demo', 1)"), {
      readOnly: true,
    }).catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe("25006"); // read_only_sql_transaction
  });

  it("closes the connection even when the work throws", async () => {
    // Remember which server process (backend) served the failing work. Other
    // test files use this database at the same time, so counting connections
    // would race; checking for this one backend doesn't.
    let pid = 0;
    await expect(
      forTenant(DEMO, async (db) => {
        pid = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))[0]!.pid;
        throw new Error("tool failed");
      }),
    ).rejects.toThrow("tool failed");
    expect(pid).toBeGreaterThan(0);
    // The server notices the closed connection within moments.
    await expect.poll(() => isConnected(pid), { timeout: 5_000, interval: 200 }).toBe(false);
  });

  it("surfaces a bad SQL statement as an error from Postgres", async () => {
    // The reason this suite uses a real database: a mock would happily accept this.
    await expect(forTenant(DEMO, (db) => db.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
  });

  it("reports an unreachable database as DatabaseUnavailableError, without the connection string", async () => {
    // Nothing listens on port 1, so the connection is refused at once.
    const url = "postgres://someone:hunter2@127.0.0.1:1/nowhere";
    const error = await forTenant(DEMO, async () => "unreachable", { connectionString: url }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(String((error as Error).message)).not.toContain("hunter2");
  });
});

describe("the test database", () => {
  it("has every migration in db/migrations applied, unchanged", async () => {
    const { Client } = await import("pg");
    const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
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

/** Whether a backend process still has a connection open. */
async function isConnected(pid: number): Promise<boolean> {
  const [row] = await forTenant(DEMO, (db) =>
    db.query<{ open: boolean }>("SELECT count(*) > 0 AS open FROM pg_stat_activity WHERE pid = $1", [pid]),
  );
  return row?.open ?? false;
}
