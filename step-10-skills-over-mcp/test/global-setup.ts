// Runs once per `npm test`, in Node (not the Workers runtime), before any test.
//
// The test run OWNS its database: it creates a brand-new database inside the
// step-10-test Neon branch, applies db/migrations/ with the real runner (the
// same code `npm run db:migrate` uses), and drops it when the run ends, so the
// branch is empty again. Tests never touch your other branches, and a wrong
// SQL statement fails here exactly as it would in production, which a mock
// could never show.
import { Client } from "pg";
import { applyMigrations } from "../scripts/migrate-core.ts";
import { readMigrationDir } from "../scripts/migration-files.ts";
import { CONNECTOR_ROLE, connectorPassword, databaseUrl, enterpriseDatabaseName, testDatabaseName, testServerUrl } from "./postgres-config.ts";

/** A run that crashed before its teardown leaves its database behind; clear those after an hour. */
const STALE_AFTER_MS = 60 * 60 * 1000;

export default async function setup(): Promise<() => Promise<void>> {
  const serverUrl = testServerUrl();
  // Two databases per run: the shared one, and one standing in for the
  // enterprise company's own database. Both get the same migrations.
  const names = [testDatabaseName(), enterpriseDatabaseName()];

  // Neon may need a few seconds to wake the branch's compute.
  const admin = new Client({ connectionString: serverUrl, connectionTimeoutMillis: 20_000 });
  admin.on("error", () => {});
  try {
    await admin.connect();
  } catch (err) {
    const code = (err as { code?: string }).code ?? (err as Error).message;
    throw new Error(`Could not connect to the step-10-test branch (${code}). Check TEST_DATABASE_URL in .dev.vars.`);
  }

  try {
    await refuseUnlessEmpty(admin);
    await dropStaleRunDatabases(admin);
    // The names are ours (test_<time>_<pid>[_ent]), checked in
    // postgres-config.ts, so they are safe in an identifier, which can't be a
    // $1 parameter.
    for (const name of names) await admin.query(`CREATE DATABASE ${name}`);
  } catch (err) {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
    throw err;
  }

  const migrations = await readMigrationDir();
  for (const name of names) {
    const db = new Client({ connectionString: databaseUrl(name), connectionTimeoutMillis: 20_000 });
    db.on("error", () => {});
    try {
      await db.connect();
      await applyMigrations(db, migrations);
      // 0005 created the connector role without a password (the file is
      // committed). Give it this run's random one, so the Worker under test can
      // sign in as it. ALTER ROLE can't take a $1 parameter, so the password is
      // passed as a parameter to format(), which quotes it as a literal (%L).
      // A role belongs to the whole branch, so both databases share it.
      const { rows } = await db.query<{ sql: string }>(
        `SELECT format('ALTER ROLE ${CONNECTOR_ROLE} WITH PASSWORD %L', $1::text) AS sql`,
        [connectorPassword()],
      );
      await db.query(rows[0]!.sql);
    } catch (err) {
      await db.end().catch(() => {});
      for (const n of names) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`);
      await admin.end();
      throw err;
    }
    await db.end();
  }

  return async () => {
    try {
      // FORCE closes any connection a test left open, so the drop can't hang.
      for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      const { rows } = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_database WHERE datname ~ '^(test|scratch)_'",
      );
      if (rows[0]!.n > 0) console.warn(`${rows[0]!.n} test database(s) are still on the test branch (another run may be going).`);
    } finally {
      await admin.end();
    }
  };
}

/**
 * The empty-database guard: the branch's own database must have no tables. A
 * branch you migrate or work on has tables, so a URL pointing at one stops here
 * before anything is created or dropped.
 */
async function refuseUnlessEmpty(admin: Client): Promise<void> {
  const { rows } = await admin.query<{ n: number }>(`
    SELECT count(*)::int AS n
      FROM information_schema.tables
     WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       AND table_schema NOT LIKE 'pg\\_%'`);
  if (rows[0]!.n > 0) {
    throw new Error(
      `The database in TEST_DATABASE_URL has ${rows[0]!.n} table(s), so it is not the empty step-10-test branch. Nothing was changed.`,
    );
  }
}

/** Drops test_/scratch_ databases left by runs that crashed more than an hour ago. */
async function dropStaleRunDatabases(admin: Client): Promise<void> {
  const { rows } = await admin.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datname ~ '^(test|scratch)_[0-9]+_[0-9a-f]+(_ent)?$'",
  );
  const cutoff = Date.now() - STALE_AFTER_MS;
  for (const { datname } of rows) {
    const createdAt = Number(datname.split("_")[1]);
    if (createdAt < cutoff) await admin.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
  }
}
