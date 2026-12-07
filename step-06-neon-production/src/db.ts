import { env } from "cloudflare:workers";
import pg, { Client, type QueryResultRow } from "pg";

// A Postgres `date` is a calendar day with no time or timezone. By default pg
// turns it into a JavaScript Date at local midnight, which can shift it by a
// day wherever the local timezone isn't UTC. Keep it as the text Postgres
// sends ("2026-01-01"). The queries also format dates and money as text
// themselves; this guards any query that forgets.
pg.types.setTypeParser(pg.types.builtins.DATE, (value: string) => value);

// The ONLY file in the Worker that imports the Postgres driver. Tools get a
// small Db object from withDb() and never see pg, a Client or a connection
// string. The connection string comes from the Hyperdrive binding and connects
// as the least-privilege role stockroom_app (db/migrations/0005). Later in this
// step withDb grows into forTenant (a transaction with the company set for
// row-level security).

/** What a tool may do with the database: run one parameterized query. */
export interface Db {
  /**
   * Runs one SQL statement written in this repo, with its values passed
   * separately as $1, $2, ... Never build SQL from strings: a value in
   * `params` can't change what the statement does, a value pasted into
   * `text` can.
   */
  query<R extends QueryResultRow>(text: string, params?: readonly unknown[]): Promise<R[]>;
}

/**
 * Neon could not be reached, or the connection broke. The tool turns this into
 * a recoverable "try again" error for the model. It never carries SQL, rows or
 * the connection string, so nothing private reaches a log or the model.
 */
export class DatabaseUnavailableError extends Error {
  constructor(public readonly reason: string) {
    super(`The database could not be reached (${reason}).`);
    this.name = "DatabaseUnavailableError";
  }
}

// Fail fast: a tool call should end within seconds with a clear error, not
// hang until the client gives up. Connecting gets longer, because Neon may
// need a few seconds to wake a compute that was suspended while idle.
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 10_000;

/**
 * Opens a connection for this one piece of work, runs `fn`, and always closes
 * the connection again.
 *
 * Why a new Client every time, and never one at module level: a Worker must
 * not keep anything between requests (book lesson 17.4), and a socket opened
 * during one request can't be used by another. Hyperdrive keeps the real
 * connections to Neon open in its pool, so opening and closing this one is
 * cheap: Cloudflare's guide says to make a new Client per request.
 *
 * `connectionString` defaults to the Hyperdrive binding's; tests pass their own.
 */
export async function withDb<T>(
  fn: (db: Db) => Promise<T>,
  connectionString: string = env.HYPERDRIVE.connectionString,
): Promise<T> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });

  // Without a listener, an error on an idle connection (Neon restarting, the
  // network dropping) is an unhandled 'error' event and crashes the request.
  // With one, it is logged and the next query fails with a normal error.
  // Only the error code is logged: never SQL, rows or the connection string.
  // In the Workers runtime the socket also reports its OWN closing, after we
  // call end(), as an error ("This socket has been closed"); that one is
  // expected, so it is not logged.
  let closing = false;
  client.on("error", (err: Error & { code?: string }) => {
    if (closing) return;
    console.error("postgres client error", { code: err.code ?? "unknown" });
  });

  try {
    await client.connect();
  } catch (err) {
    throw new DatabaseUnavailableError(errorCode(err));
  }

  try {
    return await fn({
      async query<R extends QueryResultRow>(text: string, params: readonly unknown[] = []) {
        const result = await client.query<R>(text, [...params]);
        return result.rows;
      },
    });
  } finally {
    // Close the socket even if fn threw. A failure to close is not the
    // caller's problem, so it is logged, not thrown.
    closing = true;
    await client.end().catch((err: unknown) => {
      console.error("postgres client end failed", { code: errorCode(err) });
    });
  }
}

/**
 * Runs `fn` inside ONE transaction on one connection: every statement it runs
 * is saved together at COMMIT, or none is, if anything throws (ROLLBACK). Use
 * it whenever a tool writes more than one row, so a failure halfway can never
 * leave half an order behind. Later in this step it also sets the company for
 * row-level security, and becomes forTenant.
 */
export async function withTransaction<T>(
  fn: (db: Db) => Promise<T>,
  connectionString: string = env.HYPERDRIVE.connectionString,
): Promise<T> {
  return withDb(async (db) => {
    await db.query("BEGIN");
    let result: T;
    try {
      result = await fn(db);
    } catch (err) {
      // Undo everything fn did. If the rollback itself fails (the connection
      // broke), Postgres throws the transaction away anyway, so the first
      // error is the one worth reporting.
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    }
    await db.query("COMMIT");
    return result;
  }, connectionString);
}

/** A short, safe label for an error: its code (ECONNREFUSED, 28P01, ...) or its type. */
function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") return err.code;
  return err instanceof Error ? err.name : "unknown";
}
