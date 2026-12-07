import { env } from "cloudflare:workers";
import pg, { Client, type QueryResultRow } from "pg";

// A Postgres `date` is a calendar day with no time or timezone. By default pg
// turns it into a JavaScript Date at local midnight, which can shift it by a
// day wherever the local timezone isn't UTC. Keep it as the text Postgres
// sends ("2026-01-01"). The queries also format dates and money as text
// themselves; this guards any query that forgets.
pg.types.setTypeParser(pg.types.builtins.DATE, (value: string) => value);

// The ONLY file in the Worker that imports the Postgres driver, and it exports
// ONE way to reach the database: forTenant(). Tools get a small Db object from
// it and never see pg, a Client, a connection string or a transaction. The
// connection comes from the Hyperdrive binding and signs in as the
// least-privilege role stockroom_app (db/migrations/0005), which row-level
// security applies to (0007).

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

/** Whose data a piece of work may touch: the company from the verified token. */
export interface TenantContext {
  orgId: string;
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

/** Better Auth organization IDs: letters, digits, '-' and '_'. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface ForTenantOptions {
  /**
   * BEGIN READ ONLY: Postgres refuses any write in the transaction. Every
   * tool that only reads uses it, as one more guard behind its role's rights.
   */
  readOnly?: boolean;
  /** Tests only: another database to connect to. The Worker always uses Hyperdrive. */
  connectionString?: string;
}

/**
 * Runs `fn` for ONE company, inside ONE transaction on one connection:
 *
 *   BEGIN [READ ONLY]
 *   SELECT set_config('app.tenant_id', <ctx.orgId>, true)   -- the company, for row-level security
 *   ... fn's queries ...
 *   COMMIT                                                  -- or ROLLBACK if anything threw
 *
 * Row-level security (0007) then shows and accepts only that company's rows,
 * whatever a query's WHERE clause says. The company is a $1 PARAMETER, never
 * pasted into SQL, and comes only from the verified token: callers pass the
 * request's identity, never a tool argument.
 *
 * The final `true` of set_config makes the setting LOCAL to this transaction:
 * it is gone at COMMIT or ROLLBACK, so when Hyperdrive lends this connection
 * to the next request, no company is set (lesson 19.9). Writes are all-or-
 * nothing: a failure halfway rolls back everything fn did.
 */
export async function forTenant<T>(
  ctx: TenantContext,
  fn: (db: Db) => Promise<T>,
  options: ForTenantOptions = {},
): Promise<T> {
  // Refuse before connecting: a missing or odd company is a bug in the caller,
  // and row-level security would only answer it with "no rows".
  if (!ORG_ID.test(ctx.orgId)) throw new Error("forTenant needs the verified company ID.");

  return withConnection(async (db) => {
    await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    let result: T;
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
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
  }, options.connectionString ?? env.HYPERDRIVE.connectionString);
}

/**
 * Opens a connection for this one piece of work, runs `fn`, and always closes
 * the connection again. Not exported: every query goes through forTenant.
 *
 * Why a new Client every time, and never one at module level: a Worker must
 * not keep anything between requests (book lesson 17.4), and a socket opened
 * during one request can't be used by another. Hyperdrive keeps the real
 * connections to Neon open in its pool, so opening and closing this one is
 * cheap: Cloudflare's guide says to make a new Client per request.
 */
async function withConnection<T>(fn: (db: Db) => Promise<T>, connectionString: string): Promise<T> {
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

/** A short, safe label for an error: its code (ECONNREFUSED, 28P01, ...) or its type. */
function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") return err.code;
  return err instanceof Error ? err.name : "unknown";
}
