import { env } from "cloudflare:workers";
import { createOrder, OrderInputError } from "./create-order";
import { kickPublisher } from "./event-publisher";
import { forTenant, type Db } from "./db";
import { checkRow, ImportMessageSchema, retryDelaySeconds, type ImportMessage, type ImportRow, type ReasonCode } from "./imports";
import { currentRole, mayImportOrders, type Role } from "./tenant";
import { SERVICE_IDENTITIES } from "./service-identity";
import { PLAN_CANCELLED_REASON, planDowngradedAt, stoppedByPlanChange } from "./billing";

// The queue consumers for bulk order imports (step 12). They run in the SAME
// Worker that serves /mcp (index.ts exports queue()), long after the tool call
// that started the import has answered. There is no request and no token
// here, only the message, so each message is checked again from scratch:
//
//   1. its shape (Zod) and its tenant envelope;
//   2. the import: it must exist IN THE ENVELOPE'S COMPANY (read under
//      row-level security with that company set) and have been started by the
//      envelope's user;
//   3. the user's CURRENT membership and role, read from D1 now, not the role
//      they had when they started the import (AGENTS.md: authority at run
//      time). If they were removed or demoted, the import is refused: its
//      remaining rows are recorded as failed with the reason, and no order is
//      written.
//
// Delivery is AT LEAST ONCE: a message can arrive twice, or twice at the same
// time. Every row is claimed in import_rows, whose key is (company, import,
// row number), in the same transaction that writes its order, so a row is
// imported once whatever happens.

/** The two queues (wrangler.jsonc). The step number keeps later steps from taking this step's messages. */
export const IMPORT_QUEUE = "learn-mcp-step-20-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-20-order-imports-dlq";

/** What to do with one message once it has been handled. */
export type Outcome = "ack" | "retry";

/** The queue() entry point: routes each batch by the queue it came from. */
export async function handleQueueBatch(batch: MessageBatch<unknown>): Promise<void> {
  const isDlq = batch.queue === IMPORT_DLQ;
  const isMain = batch.queue === IMPORT_QUEUE;
  const handle = isDlq ? processDeadLetter : isMain ? processImportMessage : null;
  if (!handle) {
    // A queue this Worker doesn't know: leave the messages for whoever owns it.
    console.error("queue batch from an unknown queue", { queue: batch.queue });
    batch.retryAll();
    return;
  }
  // One message at a time: each is a transaction of up to 50 orders, and
  // running them one after another keeps the load on Neon steady.
  for (const message of batch.messages) {
    const outcome = await handle(message.body);
    if (outcome === "ack") message.ack();
    else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}

/** Logs a short, safe label for an error: its code or type, never SQL, rows or names. */
function errorLabel(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") return err.code;
  return err instanceof Error ? err.name : "unknown";
}

/**
 * A problem with the ROW (its data), not with the system: recorded as a failed
 * row with its reason and never retried, because the same row would fail
 * again. Postgres classes 22 (data exception) and 23 (integrity constraint),
 * for example a CHECK constraint, are row problems too.
 */
function rowFailure(err: unknown): { code: ReasonCode; reason: string } | null {
  if (err instanceof OrderInputError) {
    // createOrder's messages are written for the chat ("Nothing was saved...");
    // keep the part that says what is wrong with the row.
    return { code: "unknown_name", reason: err.message.replace(/ Nothing was saved\..*$/s, "").slice(0, 300) };
  }
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  if (code.startsWith("22") || code.startsWith("23")) {
    return { code: "rejected_by_database", reason: `The database refused this row (code ${code}). Check its values.` };
  }
  return null;
}

/** Records rows as failed, unless they already have an outcome (a retried message changes nothing). */
async function recordFailed(db: Db, orgId: string, importId: string, rows: number[], code: ReasonCode, reason: string): Promise<void> {
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_number, status, reason_code, reason)
     SELECT $1, $2::uuid, r, 'failed', $4, $5 FROM unnest($3::int[]) AS r
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, rows, code, reason],
  );
}

const REMOVED = "The user who started this import is no longer a member of the company, so its remaining rows were not imported.";
const DEMOTED = "The user who started this import is no longer a company admin, so its remaining rows were not imported.";

/** Why the user may not import right now, or null if they may. */
function refusalFor(role: Role | null): string | null {
  if (role === null) return REMOVED;
  return mayImportOrders(role) ? null : DEMOTED;
}

/**
 * Handles one batch of an import. "ack" when the batch is finished (imported,
 * failed or refused: nothing more to do), "retry" when a passing problem (the
 * database unreachable, a dropped connection) stopped it; the transaction then
 * rolled back, so the retry starts the batch again from the same state.
 */
export async function processImportMessage(body: unknown): Promise<Outcome> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    // A message this code didn't write. Retrying can never fix it.
    console.error("import message refused: malformed");
    return "ack";
  }
  const message = parsed.data;
  const { orgId, userId, requestId } = message.tenant;
  try {
    // Re-checked NOW, for this batch: the role the user has today.
    const refusal = refusalFor(await currentRole(env.AUTH_DB, orgId, userId));
    // Step 20: and whether the company's plan went down since the import was queued.
    const downgradedAt = await planDowngradedAt(orgId);
    // A fresh placement slot: the tenant router finds this company's database
    // (shared or dedicated) the same way it does for a tool call.
    const result = await forTenant({ orgId, placement: {} }, (db) => importBatch(db, message, refusal, downgradedAt));
    if (result === "not_found") console.error("import message refused: no such import for this company and user", { requestId });
    // Step 15: the batch's orders wrote their events in the same transaction;
    // now that it committed, ask the publisher to send them (never throws).
    if (result === "done") await kickPublisher(message.tenant);
    return "ack";
  } catch (err) {
    // Anything else is treated as passing: the queue tries again later, and
    // after max_retries the message goes to the dead-letter queue, whose
    // consumer marks its rows failed, so the import still finishes.
    console.error("import batch failed; will retry", { error: errorLabel(err), requestId });
    return "retry";
  }
}

async function importBatch(db: Db, message: ImportMessage, refusal: string | null, downgradedAt: number | null = null): Promise<"done" | "refused" | "not_found"> {
  const { orgId, userId } = message.tenant;
  const { importId } = message;
  const rowNumbers = message.rows.map((r) => r.row);

  // The import must belong to the envelope's company (row-level security
  // shows no other company's imports) and to the envelope's user.
  const [found] = await db.query<{ refused_reason: string | null; queued_at: number }>(
    `SELECT refused_reason, (extract(epoch FROM created_at) * 1000)::float8 AS queued_at
       FROM imports WHERE org_id = $1 AND import_id = $2::uuid AND created_by = $3`,
    [orgId, importId, userId],
  );
  if (!found) return "not_found";

  // Step 20: an import queued before the company's plan went down stops here.
  const reason = found.refused_reason ?? refusal ?? (stoppedByPlanChange(downgradedAt, found.queued_at) ? PLAN_CANCELLED_REASON : null);
  if (reason) {
    // Refuse this import from now on, keeping the first reason given.
    await db.query(
      `UPDATE imports SET refused_reason = $3, refused_at = now() WHERE org_id = $1 AND import_id = $2::uuid AND refused_reason IS NULL`,
      [orgId, importId, reason],
    );
    await recordFailed(db, orgId, importId, rowNumbers, "refused", reason);
    return "refused";
  }

  // Rows an earlier delivery of this message already finished are skipped.
  const done = new Set(
    (
      await db.query<{ row_number: number }>(
        `SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid AND row_number = ANY($3::int[])`,
        [orgId, importId, rowNumbers],
      )
    ).map((r) => r.row_number),
  );
  const today = new Date().toISOString().slice(0, 10);
  for (const row of message.rows) {
    if (!done.has(row.row)) await importRow(db, orgId, userId, importId, row, today);
  }
  return "done";
}

/**
 * Imports one row inside the batch's transaction. A SAVEPOINT around it means
 * a row that fails undoes only its own writes; the batch carries on.
 */
async function importRow(db: Db, orgId: string, userId: string, importId: string, row: ImportRow, today: string): Promise<void> {
  const checked = checkRow(row, today);
  if (!checked.ok) {
    await recordFailed(db, orgId, importId, [row.row], "invalid_value", checked.reason);
    return;
  }
  await db.query("SAVEPOINT import_row");
  try {
    // Claim the row first. If another delivery of this message is importing
    // it right now, this INSERT waits for that transaction: if it commits, the
    // claim returns nothing and this row is skipped; if it rolls back, the
    // claim succeeds here. Either way, one order per row.
    const claimed = await db.query(
      `INSERT INTO import_rows (org_id, import_id, row_number, status)
       VALUES ($1, $2::uuid, $3, 'imported')
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING
       RETURNING row_number`,
      [orgId, importId, row.row],
    );
    if (claimed.length === 0) {
      await db.query("RELEASE SAVEPOINT import_row");
      return;
    }
    const order = await createOrder(db, orgId, userId, {
      customer: checked.customer,
      orderDate: checked.orderDate,
      items: [{ product: checked.product, quantity: checked.quantity }],
      importId,
    });
    await db.query(`UPDATE import_rows SET order_id = $4 WHERE org_id = $1 AND import_id = $2::uuid AND row_number = $3`, [
      orgId,
      importId,
      row.row,
      order.order_id,
    ]);
    await db.query("RELEASE SAVEPOINT import_row");
  } catch (err) {
    const failure = rowFailure(err);
    // Not a row problem: let the whole batch roll back and be retried.
    if (!failure) throw err;
    await db.query("ROLLBACK TO SAVEPOINT import_row");
    await db.query("RELEASE SAVEPOINT import_row");
    await recordFailed(db, orgId, importId, [row.row], failure.code, failure.reason);
  }
}

const GAVE_UP = "This row could not be imported after several tries because of a temporary problem (the database was unavailable). Import this row again later.";

/**
 * The dead-letter queue's consumer. A message lands here after max_retries
 * failed tries. Its rows are recorded as failed with a reason, so the import
 * still finishes instead of waiting forever (a dead-letter queue with no
 * consumer keeps messages for four days, then deletes them). Rows that
 * already have an outcome keep it. Nothing is imported here, so no role check
 * is needed, but the import must still be in the envelope's company. It runs
 * as the service identity service:import-dlq (step 16), not as the user.
 */
export async function processDeadLetter(body: unknown): Promise<Outcome> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("dead-letter message refused: malformed", { actor: SERVICE_IDENTITIES.importDeadLetter.id });
    return "ack";
  }
  const { tenant, importId, rows } = parsed.data;
  try {
    await forTenant({ orgId: tenant.orgId, placement: {} }, async (db) => {
      const [found] = await db.query(`SELECT 1 FROM imports WHERE org_id = $1 AND import_id = $2::uuid`, [tenant.orgId, importId]);
      if (!found) return;
      await recordFailed(db, tenant.orgId, importId, rows.map((r) => r.row), "gave_up", GAVE_UP);
    });
    return "ack";
  } catch (err) {
    console.error("dead-letter batch failed; will retry", { actor: SERVICE_IDENTITIES.importDeadLetter.id, error: errorLabel(err), requestId: tenant.requestId });
    return "retry";
  }
}
