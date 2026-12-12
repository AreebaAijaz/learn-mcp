import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Runs one query as the OWNER role on this run's test database. For fixtures
 * and checks only (reading the catalog, planting a row, reading what a tool
 * wrote). The Worker itself never connects this way: it uses HYPERDRIVE, as
 * the connector role.
 */
/**
 * Runs statements as the OWNER role inside one transaction with `orgId` set
 * for row-level security, the way the seed does. On Neon the owner also has
 * BYPASSRLS, but planting a company's rows with that company set keeps the
 * fixtures honest on any database.
 */
export async function asOwnerFor<T>(orgId: string, fn: (q: OwnerQuery) => Promise<T>, database: TestDatabase = "shared"): Promise<T> {
  const client = await ownerClientFor(database);
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(async (sql, params = []) => (await client.query(sql, params)).rows);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

/** This run's two databases: the shared one, and the enterprise company's own. */
export type TestDatabase = "shared" | "enterprise";

/** A connected OWNER client on one of this run's databases. The caller ends it. */
export async function ownerClientFor(database: TestDatabase): Promise<Client> {
  const client = new Client({
    connectionString: database === "shared" ? env.TEST_OWNER_DATABASE_URL : env.TEST_ENTERPRISE_OWNER_DATABASE_URL,
  });
  // Every Client needs an error listener: in the Workers runtime the socket
  // can report its own close as an error, which crashes without one.
  client.on("error", () => {});
  await client.connect();
  return client;
}

// `any` rows: fixtures read back a known column or two and check them.
export type OwnerQuery = (sql: string, params?: unknown[]) => Promise<any[]>;

export async function asOwner<R extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  // Every Client needs an error listener: in the Workers runtime the socket
  // can report its own close as an error, which crashes without one.
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<R>(sql, params)).rows;
  } finally {
    await client.end();
  }
}
