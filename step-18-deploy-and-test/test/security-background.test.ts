import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { IMPORT_DLQ } from "../src/import-consumer";
import type { ImportMessage } from "../src/imports";
import { SERVICE_IDENTITIES, isServiceIdentity } from "../src/service-identity";
import { callTool, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";

// STEP 16, risk: stale authority in background work, and jobs with no person.
//
// Removal and demotion MID-RUN are proven for each kind of background work by
// the step's existing tests (listed in SECURITY.md):
//   queue consumer   imports.test.ts        "authority at run time" (removed, demoted)
//   Workflow steps   report-workflow.test.ts "authority at run time" (approver demoted/removed, starter removed)
//   Tasks            report-tasks.test.ts    "authority at run time"
//   event delivery   events-delivery.test.ts "authority at delivery time" (removed, demoted)
// This file proves the no-person side: the service identities are named, and
// the dead-letter consumer (service:import-dlq) can only record failures.

vi.setConfig({ testTimeout: 240_000 });

let admin: Connection;
let sent: ImportMessage[] = [];
beforeAll(async () => {
  admin = await connectNewUser("Background Admin");
  await seedCompany(admin.orgId);
});
beforeEach(() => {
  sent = [];
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) sent.push(m.body as ImportMessage);
    return undefined as never;
  });
});
afterEach(() => vi.restoreAllMocks());

describe("service identities", () => {
  it("each has its own name and a single allowed action, and can't be mistaken for a user", () => {
    const ids = Object.values(SERVICE_IDENTITIES).map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of Object.values(SERVICE_IDENTITIES)) {
      expect(isServiceIdentity(s.id)).toBe(true);
      expect(s.may.length).toBeGreaterThan(10);
    }
    expect(isServiceIdentity(admin.userId)).toBe(false);
  });

  it("the dead-letter consumer records failed rows and writes no order, even after the user who started it was removed", async () => {
    const csv = ["customer,order_date,product,quantity", "Rawal Retail,2026-03-01,Sugar 1kg,1", "Rawal Retail,2026-03-02,Sugar 1kg,2"].join("\n");
    const started = await callTool(admin, "bulk_import_orders", { csv });
    const importId = started.result.structuredContent.import_id as string;
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(admin.userId, admin.orgId).run();

    const batch = createMessageBatch(IMPORT_DLQ, sent.map((body, i) => ({ id: `dlq-${i}`, timestamp: new Date(), attempts: 4, body })));
    const ctx = createExecutionContext();
    await worker.queue(batch);
    expect((await getQueueResult(batch, ctx)).retryMessages).toEqual([]);

    const { orders, failed } = await asOwnerFor(admin.orgId, async (q) => ({
      orders: Number((await q("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND import_id = $2::uuid", [admin.orgId, importId]))[0].n),
      failed: Number((await q("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid AND reason_code = 'gave_up'", [admin.orgId, importId]))[0].n),
    }));
    expect(orders).toBe(0);
    expect(failed).toBe(2);
  });
});
