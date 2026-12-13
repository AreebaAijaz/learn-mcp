import { env } from "cloudflare:workers";
import { Client } from "pg";

// Throwaway databases for tests that must start from nothing (the migration
// runner tests). Each one is created inside the step-11-test Neon branch and
// dropped by the test that made it, so tests never see each other's tables
// and the branch is empty again afterwards.

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** Runs `fn` with a connection to the test branch's own database. */
async function onTestBranch<T>(fn: (admin: Client) => Promise<T>): Promise<T> {
  const admin = new Client({ connectionString: env.TEST_SERVER_URL, connectionTimeoutMillis: 20_000 });
  admin.on("error", () => {});
  await admin.connect();
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

export interface ScratchDatabase {
  url: string;
  /** A connected client; call drop() when done, which also closes it. */
  client: Client;
  drop(): Promise<void>;
}

/** A new, empty database with a connected client. */
export async function scratchDatabase(): Promise<ScratchDatabase> {
  // scratch_<time>_<random hex>: safe in an identifier, and the time lets the
  // global setup clear one left behind by a run that crashed.
  const name = `scratch_${Date.now()}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await onTestBranch((admin) => admin.query(`CREATE DATABASE ${name}`));
  const url = withDatabase(env.TEST_SERVER_URL, name);
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 20_000 });
  client.on("error", () => {});
  await client.connect();
  return {
    url,
    client,
    async drop() {
      await client.end().catch(() => {});
      await onTestBranch((admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
