import { waitUntil } from "cloudflare:workers";
import { forTenant } from "./db";
import type { TenantContext } from "./tenant";

// STEP 16: the audit log (db/migrations/0019_audit_log.sql).
//
// One row per tool call: company, actor, tool, result, request ID, time.
// Never the arguments, the result's content, a name, an email or a token, so
// the log can't leak personal data or a secret. The connector role may only
// INSERT, so nothing the Worker does later can edit or hide a row.
//
// The write runs after the tool answered (waitUntil), so it adds no delay,
// and a failed audit write is logged but never fails the user's call.

export type AuditResult = "ok" | "error" | "input_required";

export interface AuditRecord {
  readonly actor: string;
  readonly tool: string;
  readonly result: AuditResult;
}

/**
 * Where audit rows go. An object, so the tests can replace `write` (by
 * default test/capture-events.ts captures it, and only the audit tests let
 * it reach the database).
 */
export const auditSink = {
  async write(tenant: Pick<TenantContext, "orgId" | "placement" | "requestId">, record: AuditRecord): Promise<void> {
    await forTenant({ orgId: tenant.orgId, placement: tenant.placement }, (db) =>
      db.query(`INSERT INTO audit_log (org_id, actor, tool, result, request_id) VALUES ($1, $2, $3, $4, $5::uuid)`, [
        tenant.orgId,
        record.actor,
        record.tool,
        record.result,
        tenant.requestId,
      ]),
    );
  },
};

/** What a tool's answer counts as in the log. */
export function auditResultOf(result: unknown): AuditResult {
  const r = (result ?? {}) as { isError?: boolean; inputRequests?: unknown; structuredContent?: { status?: unknown } };
  if (r.inputRequests !== undefined) return "input_required";
  if (r.structuredContent?.status === "confirmation_needed") return "input_required";
  return r.isError ? "error" : "ok";
}

/** Records a call in the background; never throws into the tool. */
export function recordAudit(tenant: Pick<TenantContext, "orgId" | "placement" | "requestId">, record: AuditRecord): void {
  const done = auditSink.write(tenant, record).catch((err: unknown) => {
    console.error("audit write failed", { requestId: tenant.requestId, error: err instanceof Error ? err.name : "unknown" });
  });
  try {
    waitUntil(done);
  } catch {
    // Outside a request (a unit test): the promise still runs on its own.
  }
}
