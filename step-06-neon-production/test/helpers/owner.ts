import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Runs one query as the OWNER role on this run's test database. For fixtures
 * and checks only (reading the catalog, planting a row, reading what a tool
 * wrote). The Worker itself never connects this way: it uses HYPERDRIVE, as
 * the connector role.
 */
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
