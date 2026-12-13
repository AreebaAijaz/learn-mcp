import { env } from "cloudflare:workers";
import pg, { Client, type QueryResultRow } from "pg";
import { inSpan } from "./trace";
import { SHARED_DATABASE, type DatabaseBinding } from "./tenant-databases";
import { CATALOG_SQL, connectionStringFor, placementFrom, type Placement, type PlacementSlot } from "./tenant-router";

// A Postgres `date` is a calendar day with no time or timezone. By default pg
// turns it into a JavaScript Date at local midnight, which can shift it by a
// day wherever the local timezone isn't UTC. Keep it as the text Postgres
// sends ("2026-01-01"). The queries also format dates and money as text
// themselves; this guards any query that forgets.
pg.types.setTypeParser(pg.types.builtins.DATE, (value: string) => value);

// The ONLY file in the Worker that imports the Postgres driver, and it exports
// ONE way to reach a database: forTenant(). Tools get a small Db object from
// it and never see pg, a Client, a connection string, a tier or a transaction.
// The connection comes from the Hyperdrive binding the tenant router chose for
// the company (shared, or the company's own database) and signs in as the
// least-privilege role stockroom_app (db/migrations/0005), which row-level
// security applies to (0007) in every tenant database.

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
 * Whose data a piece of work may touch, and where it lives. Tools pass the
 * request's TenantContext (src/tenant.ts): the company from the verified token
 * and its placement slot, which the tenant router fills on first use. Tests and
 * scripts that must reach one database on purpose name it in `database`.
 */
export type DataScope = { orgId: string; placement: PlacementSlot } | { orgId: string; database: DatabaseBinding };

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
 * The connect and query limits for this Worker. Production always uses 10 s:
 * there the connection is to Hyperdrive, inside Cloudflare's network, near its
 * pool. The tests have no Hyperdrive pool and talk straight to Neon from the
 * developer's machine, which can be far from the Neon region and slow, so
 * vitest.config.ts may set TEST_DB_TIMEOUT_MS. Anything missing or outside 1
 * to 120 seconds falls back to the production value.
 */
function timeoutMs(production: number): number {
  const override = Number(env.TEST_DB_TIMEOUT_MS);
  return Number.isInteger(override) && override >= 1_000 && override <= 120_000 ? override : production;
}

/** Better Auth organization IDs: letters, digits, '-' and '_'. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface ForTenantOptions {
  /**
   * BEGIN READ ONLY: Postgres refuses any write in the transaction. Every
   * tool that only reads uses it, as one more guard behind its role's rights.
   */
  readOnly?: boolean;
  /** Tests only: another database to connect to. The Worker always uses its Hyperdrive bindings. */
  connectionString?: string;
}

/**
 * Runs `fn` for ONE company, in that company's database (the Hyperdrive
 * binding the tenant router chose), inside ONE transaction on one connection:
 *
 *   BEGIN [READ ONLY]
 *   SELECT set_config('app.tenant_id', <ctx.orgId>, true)   -- the company, for row-level security
 *   ... fn's queries ...
 *   COMMIT                                                  -- or ROLLBACK if anything threw
 *
 * Row-level security (0007) then shows and accepts only that company's rows,
 * whatever a query's WHERE clause says. The company is a $1 PARAMETER, never
 * pasted into SQL, and comes only from the verified token: callers pass the
 * request's tenant context, never a tool argument.
 *
 * The final `true` of set_config makes the setting LOCAL to this transaction:
 * it is gone at COMMIT or ROLLBACK, so when Hyperdrive lends this connection
 * to the next request, no company is set (lesson 19.9). Writes are all-or-
 * nothing: a failure halfway rolls back everything fn did.
 */
export async function forTenant<T>(
  ctx: DataScope,
  fn: (db: Db) => Promise<T>,
  options: ForTenantOptions = {},
): Promise<T> {
  // Refuse before connecting: a missing or odd company is a bug in the caller,
  // and row-level security would only answer it with "no rows".
  if (!ORG_ID.test(ctx.orgId)) throw new Error("forTenant needs the verified company ID.");
  // Step 17: one custom span per transaction, so a trace shows how long the
  // database took (connect, the tenant router, the queries) inside a tool
  // call. Only the company, the request ID and READ ONLY: never SQL or rows.
  const requestId = (ctx as { requestId?: unknown }).requestId;
  return inSpan(
    "db.transaction",
    { "org.id": ctx.orgId, "db.read_only": options.readOnly === true, "request.id": typeof requestId === "string" ? requestId : undefined },
    () => runForTenant(ctx, fn, options),
  );
}

/** forTenant's work, inside its span. */
async function runForTenant<T>(ctx: DataScope, fn: (db: Db) => Promise<T>, options: ForTenantOptions): Promise<T> {

  // Where the company lives: named outright, or already found this request.
  const known = "database" in ctx ? ctx.database : ctx.placement.known?.database;
  if (known || options.connectionString) {
    return withConnection(
      (db) => inTransaction(db, ctx.orgId, options, fn),
      options.connectionString ?? connectionStringFor(known!),
    );
  }

  // First database call of this request: ask the tenant router. It reads the
  // catalog on the SHARED database, inside the same transaction a shared-tier
  // company's work then runs in, so the shared tier pays one extra query and
  // no extra connection.
  const slot = (ctx as { placement: PlacementSlot }).placement;
  const shared = await withConnection(
    (db) =>
      inTransaction(db, ctx.orgId, options, async (tx) => {
        const placement = placementFrom((await tx.query<CatalogRow>(CATALOG_SQL, [ctx.orgId]))[0]);
        slot.known = placement;
        return placement.database === SHARED_DATABASE ? { done: true as const, result: await fn(tx) } : { done: false as const };
      }),
    connectionStringFor(SHARED_DATABASE),
  );
  if (shared.done) return shared.result;
  // A dedicated company: its work runs in its own database, never the shared one.
  return withConnection((db) => inTransaction(db, ctx.orgId, options, fn), connectionStringFor(slot.known!.database));
}

type CatalogRow = { tier: string; hyperdrive_binding: string | null };

/**
 * Where the company lives, for code that needs to say so (whoami). Uses the
 * answer this request already has, or asks the tenant router once.
 */
export async function placementOf(ctx: { orgId: string; placement: PlacementSlot }): Promise<Placement> {
  if (!ctx.placement.known) await forTenant(ctx, async () => undefined, { readOnly: true });
  return ctx.placement.known!;
}

/** A Stripe Checkout session ID (cs_...) or subscription ID (sub_...): the only keys the billing lookup takes. */
const BILLING_OBJECT_ID = /^(cs_[A-Za-z0-9_]{1,250}|sub_[A-Za-z0-9]{1,200})$/;

/**
 * Step 20: THE ONE NARROW LOOKUP for the Stripe webhook, which arrives with no
 * signed-in user and so no company. Forced row-level security hides every
 * billing row from a transaction with no company set, so this function, and
 * nothing else, opens a READ ONLY transaction on the SHARED database that sets
 * app.billing_lookup (never app.tenant_id) to the one Stripe ID, and reads the
 * company of the Checkout session the server recorded for it (migration 0020,
 * policy billing_lookup). It returns that company's ID and nothing more, or
 * null if the server never created that session.
 *
 * The caller then changes the plan through forTenant() with this company set,
 * as for any other write. The company comes from OUR record of the session,
 * never from Stripe metadata or anything a client sent.
 */
export async function companyForBillingObject(stripeId: string): Promise<string | null> {
  if (!BILLING_OBJECT_ID.test(stripeId)) return null;
  return inSpan("db.billing_lookup", {}, () =>
    withConnection(async (db) => {
      await db.query("BEGIN READ ONLY");
      try {
        await db.query("SELECT set_config('app.billing_lookup', $1, true)", [stripeId]);
        const rows = await db.query<{ org_id: string }>(
          "SELECT DISTINCT org_id FROM checkout_sessions WHERE session_id = $1 OR subscription_id = $1",
          [stripeId],
        );
        await db.query("COMMIT");
        // Two companies for one Stripe ID can't happen (both columns are
        // unique); if it ever did, refuse rather than guess.
        return rows.length === 1 && ORG_ID.test(rows[0]!.org_id) ? rows[0]!.org_id : null;
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }, connectionStringFor(SHARED_DATABASE)),
  );
}

/** BEGIN, set the company for this transaction only, run fn, COMMIT (or ROLLBACK). */
async function inTransaction<T>(db: Db, orgId: string, options: ForTenantOptions, fn: (db: Db) => Promise<T>): Promise<T> {
  await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
  let result: T;
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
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
    connectionTimeoutMillis: timeoutMs(CONNECT_TIMEOUT_MS),
    query_timeout: timeoutMs(QUERY_TIMEOUT_MS),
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
