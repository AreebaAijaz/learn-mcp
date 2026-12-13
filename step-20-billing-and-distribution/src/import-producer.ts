import { env } from "cloudflare:workers";
import { inSpan } from "./trace";
import { forTenant } from "./db";
import { importMessages, type ImportMessage, type ImportRow } from "./imports";
import { envelopeFrom, type TenantContext } from "./tenant";

// The producer side of bulk imports (step 12): records the import in Neon,
// then puts its rows on the order-imports queue in batches of 50, each
// wrapped in the tenant envelope. The tool answers as soon as the messages
// are on the queue; the consumer (src/import-consumer.ts) does the work.

/** sendBatch takes at most 100 messages and 256 KB per call; stay well under. */
const MAX_MESSAGES_PER_SEND = 100;
const MAX_BYTES_PER_SEND = 200_000;

export interface StartedImport {
  importId: string;
  totalRows: number;
  batches: number;
  /** Rows whose message could not be put on the queue (recorded as failed). */
  notQueued: number;
}

/** Groups messages into sendBatch calls that stay under the queue's limits. */
export function sendGroups(messages: ImportMessage[]): ImportMessage[][] {
  const groups: ImportMessage[][] = [];
  let group: ImportMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    const size = new TextEncoder().encode(JSON.stringify(message)).length;
    if (group.length > 0 && (group.length >= MAX_MESSAGES_PER_SEND || bytes + size > MAX_BYTES_PER_SEND)) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(message);
    bytes += size;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

const NOT_QUEUED = "This row could not be put on the import queue, so it was not imported. Import it again.";

/** Records the import for the caller's company and queues its rows. */
export async function startImport(tenant: TenantContext, rows: ImportRow[]): Promise<StartedImport> {
  const importId = crypto.randomUUID();
  const messages = importMessages(envelopeFrom(tenant), importId, rows);

  // 1. The import row first, COMMITTED before any message is sent, so the
  //    consumer always finds it. The company and user come from the token.
  await forTenant(tenant, (db) =>
    db.query(`INSERT INTO imports (org_id, import_id, created_by, total_rows, batches) VALUES ($1, $2::uuid, $3, $4, $5)`, [
      tenant.orgId,
      importId,
      tenant.userId,
      rows.length,
      messages.length,
    ]),
  );

  // 2. The messages. A group that fails to send is recorded as failed rows,
  //    so the import still finishes and its status says what happened.
  const unsent: number[] = [];
  for (const group of sendGroups(messages)) {
    try {
      // Step 17: a custom span, so a trace shows the send and how many messages it carried.
      await inSpan("queue.send", { "queue.name": "order-imports", "queue.messages": group.length, "org.id": tenant.orgId, "request.id": tenant.requestId }, () =>
        env.ORDER_IMPORTS.sendBatch(group.map((body) => ({ body, contentType: "json" as const }))),
      );
    } catch (err) {
      console.error("import messages could not be queued", { error: err instanceof Error ? err.name : "unknown", requestId: tenant.requestId });
      unsent.push(...group.flatMap((m) => m.rows.map((r) => r.row)));
    }
  }
  if (unsent.length > 0) {
    await forTenant(tenant, (db) =>
      db.query(
        `INSERT INTO import_rows (org_id, import_id, row_number, status, reason_code, reason)
         SELECT $1, $2::uuid, r, 'failed', 'not_queued', $4 FROM unnest($3::int[]) AS r
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [tenant.orgId, importId, unsent, NOT_QUEUED],
      ),
    );
  }
  return { importId, totalRows: rows.length, batches: messages.length, notQueued: unsent.length };
}
