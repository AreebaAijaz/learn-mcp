import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, checksum, parseMigrationFile, planMigrations, type Migration } from "../scripts/migrate-core";
import { scratchDatabase, type ScratchDatabase } from "./helpers/postgres";

// The migration runner, against a fresh, empty database per test. These
// migrations are small made-up ones; the real db/migrations are checked in db.test.ts.

const m = (file: string, sql: string): Migration => parseMigrationFile(file, sql);

const CREATE_A = m("0001_create_a.sql", "CREATE TABLE a (id int PRIMARY KEY);");
const CREATE_B = m("0002_create_b.sql", "CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a (id));");
const BROKEN = m("0003_broken.sql", "CREATE TABLE c (id int PRIMARY KEY); SELECT * FROM no_such_table;");

let scratch: ScratchDatabase;
beforeEach(async () => {
  scratch = await scratchDatabase();
});
afterEach(async () => {
  await scratch.drop();
});

async function tables(): Promise<string[]> {
  const { rows } = await scratch.client.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
  );
  return rows.map((r) => r.name);
}

async function recorded(): Promise<string[]> {
  const { rows } = await scratch.client.query<{ version: string }>(
    "SELECT version FROM public.schema_migrations ORDER BY version",
  );
  return rows.map((r) => r.version);
}

describe("applyMigrations", () => {
  it("applies pending migrations in number order and records each one", async () => {
    // Given out of order on purpose: the runner sorts by number.
    const ran = await applyMigrations(scratch.client, [CREATE_B, CREATE_A]);
    expect(ran.map((x) => x.version)).toEqual(["0001", "0002"]);
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]);
    expect(await recorded()).toEqual(["0001", "0002"]);
    const { rows } = await scratch.client.query("SELECT checksum FROM public.schema_migrations WHERE version = '0001'");
    expect(rows[0].checksum).toBe(await checksum(CREATE_A.sql));
  });

  it("applies nothing the second time", async () => {
    await applyMigrations(scratch.client, [CREATE_A, CREATE_B]);
    expect(await applyMigrations(scratch.client, [CREATE_A, CREATE_B])).toEqual([]);
  });

  it("applies only the new migration when one is added", async () => {
    await applyMigrations(scratch.client, [CREATE_A]);
    const ran = await applyMigrations(scratch.client, [CREATE_A, CREATE_B]);
    expect(ran.map((x) => x.version)).toEqual(["0002"]);
  });

  it("rolls back a failing migration completely and does not record it", async () => {
    await expect(applyMigrations(scratch.client, [CREATE_A, CREATE_B, BROKEN])).rejects.toThrow(
      /0003_broken\.sql failed and was rolled back: .*no_such_table/,
    );
    // 0001 and 0002 committed; 0003's table c was rolled back with it.
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]);
    expect(await recorded()).toEqual(["0001", "0002"]);
  });

  it("refuses an applied migration that was edited afterwards", async () => {
    await applyMigrations(scratch.client, [CREATE_A]);
    const edited = m("0001_create_a.sql", "CREATE TABLE a (id bigint PRIMARY KEY);");
    await expect(applyMigrations(scratch.client, [edited])).rejects.toThrow(/edited after it was applied/);
  });

  it("refuses when an applied migration's file is missing", async () => {
    await applyMigrations(scratch.client, [CREATE_A, CREATE_B]);
    await expect(applyMigrations(scratch.client, [CREATE_B])).rejects.toThrow(/0001_create_a\.sql .* file is missing/);
  });

  it("refuses a new migration numbered below one that already ran", async () => {
    await applyMigrations(scratch.client, [CREATE_A, m("0005_later.sql", "SELECT 1;")]);
    await expect(applyMigrations(scratch.client, [CREATE_A, CREATE_B, m("0005_later.sql", "SELECT 1;")])).rejects.toThrow(
      /0002_create_b\.sql is numbered below 0005/,
    );
  });

  it("refuses two migrations with the same number", async () => {
    await expect(applyMigrations(scratch.client, [CREATE_A, m("0001_other.sql", "SELECT 1;")])).rejects.toThrow(
      /share the number 0001/,
    );
  });
});

describe("planMigrations (the dry run)", () => {
  it("lists what would run and changes nothing", async () => {
    const plan = await planMigrations(scratch.client, [CREATE_A, CREATE_B]);
    expect(plan.pending.map((x) => x.version)).toEqual(["0001", "0002"]);
    expect(await tables()).toEqual([]); // not even schema_migrations
  });
});

describe("parseMigrationFile", () => {
  it("rejects names that don't follow NNNN_name.sql", () => {
    expect(() => parseMigrationFile("1_create.sql", "")).toThrow(/not a migration file name/);
    expect(() => parseMigrationFile("0001-Create.sql", "")).toThrow(/not a migration file name/);
  });
});
