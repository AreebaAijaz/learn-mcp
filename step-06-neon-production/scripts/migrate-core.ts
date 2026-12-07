// The migration runner's logic, with no file system and no driver import, so
// the same code runs from the command line (scripts/migrate.ts, in Node) and
// inside the tests (in the Workers runtime). Only the caller reads the files.
//
// A migration is a numbered SQL file in db/migrations/, like 0001_flat_sales.sql.
// Each one runs ONCE per database, in order, inside its own transaction, and is
// recorded in public.schema_migrations with a checksum of its text. So every
// database (your dev branch, the step-06 branch, a test database) ends up with
// exactly the same schema, built the same way.

/**
 * One migration file: version "0001", name "flat_sales", and its SQL.
 * A `type` rather than an `interface`, so vitest.config.ts can pass a list of
 * them to the tests as a plain JSON binding.
 */
export type Migration = {
  version: string;
  name: string;
  sql: string;
};

/**
 * The little the runner needs from a database connection. A pg Client fits it.
 * `any` rows because the runner reads only a few known columns and checks them.
 */
export interface MigrationClient {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

/** 0001_flat_sales.sql -> version 0001, name flat_sales. Lowercase, digits, underscores. */
export const MIGRATION_FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

// Any fixed number works; every copy of this runner uses the same one, so two
// runs against one database wait for each other instead of colliding.
const LOCK_KEY = 5_050_505;

export function parseMigrationFile(fileName: string, sql: string): Migration {
  const match = MIGRATION_FILE.exec(fileName);
  if (!match) {
    throw new Error(
      `${fileName} is not a migration file name. Use four digits, an underscore and a lowercase name, like 0003_add_products.sql.`,
    );
  }
  return { version: match[1]!, name: match[2]!, sql };
}

/** SHA-256 of the file text, as hex. Web Crypto works in both Node and Workers. */
export async function checksum(sql: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface MigrationPlan {
  /** Already applied, and unchanged since. */
  applied: Migration[];
  /** Not applied yet, in the order they will run. */
  pending: Migration[];
}

/**
 * Works out what would run, WITHOUT changing anything, and refuses any state
 * that would leave databases different from each other:
 *   - two files with the same number;
 *   - an applied migration whose file was edited or deleted (add a new
 *     migration instead: the old one already ran on other databases);
 *   - a new file numbered below one that already ran (it would run in a
 *     different order here than on a fresh database).
 */
export async function planMigrations(client: MigrationClient, migrations: Migration[]): Promise<MigrationPlan> {
  const sorted = [...migrations].sort((a, b) => a.version.localeCompare(b.version));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.version === sorted[i - 1]!.version) {
      throw new Error(`Two migrations share the number ${sorted[i]!.version}. Renumber one of them.`);
    }
  }

  const appliedRows = await readApplied(client);
  const byVersion = new Map(sorted.map((m) => [m.version, m]));

  const applied: Migration[] = [];
  for (const row of appliedRows) {
    const file = byVersion.get(row.version);
    if (!file) {
      throw new Error(
        `Migration ${row.version}_${row.name}.sql was applied to this database but its file is missing. Restore the file; never delete an applied migration.`,
      );
    }
    if ((await checksum(file.sql)) !== row.checksum) {
      throw new Error(
        `Migration ${row.version}_${row.name}.sql was edited after it was applied. Put the file back as it was and write a new migration for the change.`,
      );
    }
    applied.push(file);
  }

  const latest = appliedRows.at(-1)?.version ?? "";
  const pending = sorted.filter((m) => !appliedRows.some((r) => r.version === m.version));
  const outOfOrder = pending.find((m) => m.version < latest);
  if (outOfOrder) {
    throw new Error(
      `Migration ${outOfOrder.version}_${outOfOrder.name}.sql is numbered below ${latest}, which already ran. Give it a number above ${latest}.`,
    );
  }
  return { applied, pending };
}

/**
 * Applies every pending migration, in order. Each file runs in its own
 * transaction together with its schema_migrations row, so a failing file
 * leaves no half-made tables and is not recorded: fix it and run again.
 * Returns the migrations it applied.
 */
export async function applyMigrations(client: MigrationClient, migrations: Migration[]): Promise<Migration[]> {
  // Waits if another run holds the lock, so two runs never interleave.
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    text PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    // Planned under the lock, so it reflects what is really applied now.
    const { pending } = await planMigrations(client, migrations);
    for (const migration of pending) {
      await client.query("BEGIN");
      try {
        // No parameters, so pg sends the whole file at once and Postgres runs
        // every statement in it, all inside this transaction.
        await client.query(migration.sql);
        await client.query("INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
          migration.version,
          migration.name,
          await checksum(migration.sql),
        ]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Migration ${migration.version}_${migration.name}.sql failed and was rolled back: ${reason}`);
      }
    }
    return pending;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}

interface AppliedRow {
  version: string;
  name: string;
  checksum: string;
}

/** The applied migrations, oldest first, or none if the table doesn't exist yet. */
async function readApplied(client: MigrationClient): Promise<AppliedRow[]> {
  const { rows } = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists");
  if (!rows[0]?.exists) return [];
  const result = await client.query("SELECT version, name, checksum FROM public.schema_migrations ORDER BY version");
  return result.rows as AppliedRow[];
}
