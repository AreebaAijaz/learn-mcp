import { env, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { forTenant, type Db } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalPayloadSchema,
  askConfirmation,
  cancelRun,
  computeTotals,
  CONFIRM_ABOVE_MONTHS,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  ConfirmationPayloadSchema,
  countYearOrders,
  failRun,
  plainFailure,
  FINAL_STATUSES,
  getRun,
  MAX_PAGES,
  PAGE_SIZE,
  periodWords,
  publishReport,
  recordCount,
  readOrdersPage,
  refuseRun,
  ReportParamsSchema,
  saveReport,
  setRunStatus,
  type PageCursor,
  type ReportParams,
  type ReportRun,
  type ReportStatus,
  type ReportSummary,
} from "./reports";
import { currentRole, tenantWorkflowId } from "./tenant";
import { PLAN_CANCELLED_REASON, planDowngradedAt, stoppedByPlanChange } from "./billing";
import { SERVICE_IDENTITIES } from "./service-identity";

// THE GenerateSalesReport WORKFLOW (step 13): one durable job per year-end
// report, defined and bound in the SAME Worker that serves /mcp
// (wrangler.jsonc "workflows", exported from src/index.ts).
//
// How durable execution works here: run() is a recipe of NAMED steps. Each
// step.do() runs its callback once and SAVES the result under the step's name.
// Whenever the instance starts again (after a wait, a retry, a crash or a
// redeploy), run() is replayed from the top, and every step that already
// finished returns its saved result instead of running again. That only works
// if the step names come out the same on every replay, so they are FIXED
// strings (a page step's name comes from its page number, which comes from a
// saved step result), never Date.now() or a random value.
//
// Each step:
//   - re-checks the tenant envelope against the run's record in Neon (inRun);
//   - re-checks that the person who started the run is STILL a member
//     (authority at run time), and stops the run as "refused" if not;
//   - reaches Neon only through forTenant() with a fresh placement slot, so the
//     tenant router picks the company's database (shared or dedicated) exactly
//     as it does for a tool call, with row-level security set for that company;
//   - is safe to retry (see the comment on each), because a failed step is
//     tried again and a step that committed may still be reported as failed.
//
// STEP 14 adds, for the Tasks extension (src/report-tasks.ts):
//   - `months` (default 12): the report covers that many months ending
//     31 December of `year`;
//   - a report over 12 months started as a TASK (askToConfirm) stops after
//     counting, in status awaiting_confirmation (the task's input_required),
//     and WAITS for the "confirmation" event that tasks/update sends with the
//     user's answer. "no", no answer within a day, or a starter who is no
//     longer a member all end the run "cancelled"/"refused" with a reason,
//     before a single page is read;
//   - progress: the count step records the page total, and each page step its
//     page number, so tasks/get can say "page 2 of 5" from real stages;
//   - a cancelled run (tasks/cancel) is ended in Neon FIRST and then the
//     instance is terminated; every step re-checks the run first (inRun), so
//     a step already in flight writes nothing, and nothing is ever published.
//
// The params are the tenant envelope (orgId, userId, requestId), the year and
// (step 14) months and askToConfirm, nothing else. The run code is not a param: it is part of the instance ID
// (org-<orgId>-run-<runId>), which the Workflow reads back and checks.

/** Database steps: Neon may be waking up or a connection may drop, so retry a few times, backing off. */
const DB_STEP = { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
/** The publish step: fewer retries, since it re-reads the approver's role every time anyway. */
const PUBLISH_STEP = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

const STARTER_REMOVED = "The person who started this report is no longer a member of the company, so the report was stopped and not published.";
const APPROVER_DEMOTED =
  "The admin who approved this report is no longer an admin of the company, so it was not published. Start a new report and ask a current admin to approve it.";
const DECLINED = (months: number) => `You chose not to run this ${months}-month report, so it was cancelled. Nothing was read, saved or published.`;
const NOT_CONFIRMED = (months: number) =>
  `No one confirmed this ${months}-month report within a day, so it was cancelled. Nothing was read, saved or published. Start it again if it is still needed.`;
const APPROVER_REMOVED =
  "The admin who approved this report is no longer a member of the company, so it was not published. Start a new report and ask a current admin to approve it.";

/** What a guarded step returns: its value, or the status the run ended with. Small and serializable. */
/** A page step's tiny result: how many orders it read and where it ended. */
type PageRead = { count: number; last: PageCursor | null };

type Guarded<T> = { ok: true; value: T } | { ok: false; status: ReportStatus };

/** What the instance returns when it ends. */
export interface ReportOutput {
  runId: string;
  status: ReportStatus;
  summary: ReportSummary | null;
}

/** The run code from the instance ID, checked against the envelope's company. */
export function runIdFrom(params: ReportParams, instanceId: string): string {
  const runId = /-run-([A-Z0-9]{10})$/.exec(instanceId)?.[1];
  if (!runId || tenantWorkflowId(params, runId) !== instanceId) {
    throw new NonRetryableError("This run's ID does not belong to the company in its tenant envelope.");
  }
  return runId;
}

/**
 * Runs one step's database work for this run, after re-checking:
 *   1. the run's record exists IN THE ENVELOPE'S COMPANY (row-level security
 *      plus the org_id filter), was started by the envelope's user, for this year;
 *   2. the run hasn't already ended (a replayed step after an end does nothing);
 *   3. the starter is STILL a member of the company, read from D1 now;
 *   4. step 20: the company's plan has not gone DOWN (a cancelled
 *      subscription) since the run was queued, read from Neon now. If it
 *      has, the run is cancelled with a reason instead of finishing on a plan
 *      the company no longer has.
 * A mismatch in 1 is a bug or tampering, so it fails the run for good
 * (NonRetryableError); retrying could never fix it.
 */
async function inRun<T>(p: ReportParams, runId: string, fn: (db: Db, run: ReportRun) => Promise<T>): Promise<Guarded<T>> {
  const starterRole = await currentRole(env.AUTH_DB, p.orgId, p.userId);
  const downgradedAt = await planDowngradedAt(p.orgId);
  return forTenant({ orgId: p.orgId, placement: {} }, async (db): Promise<Guarded<T>> => {
    const run = await getRun(db, p.orgId, runId);
    if (!run || run.requested_by !== p.userId || run.year !== p.year || run.months !== (p.months ?? 12)) {
      console.error("report run refused: record does not match envelope", { requestId: p.requestId });
      throw new NonRetryableError("This run's record does not match its tenant envelope.");
    }
    if (FINAL_STATUSES.includes(run.status)) return { ok: false, status: run.status };
    if (starterRole === null) {
      await refuseRun(db, p.orgId, runId, STARTER_REMOVED);
      return { ok: false, status: "refused" };
    }
    if (stoppedByPlanChange(downgradedAt, run.created_at)) {
      await cancelRun(db, p.orgId, runId, SERVICE_IDENTITIES.billing.id, PLAN_CANCELLED_REASON);
      return { ok: false, status: "cancelled" };
    }
    return { ok: true, value: await fn(db, run) };
  });
}

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutput> {
    // The envelope is checked before any step: a malformed one ends the run
    // at once, with nothing read or written.
    const parsed = ReportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("This run's params are not a valid tenant envelope.");
    const p = parsed.data;
    const runId = runIdFrom(p, event.instanceId);
    const { orgId, userId, year } = p;
    const months = p.months ?? 12;
    const mustConfirm = months > CONFIRM_ABOVE_MONTHS && p.askToConfirm === true;
    const end = (status: ReportStatus, summary: ReportSummary | null = null): ReportOutput => ({ runId, status, summary });

    try {
      // 1a. Count the year's orders. Idempotent: it only reads, and sets the
      //     same status and label each time.
      //     Step 14: it also records the page total (progress), and a long
      //     report started as a task asks to be confirmed instead of reading.
      const counted = await step.do("count orders", DB_STEP, () =>
        inRun(p, runId, async (db) => {
          const orders = await countYearOrders(db, orgId, year, months);
          const pages = Math.ceil(orders / PAGE_SIZE);
          if (pages > MAX_PAGES) {
            throw new NonRetryableError(`This period has ${orders} orders, more than the ${MAX_PAGES * PAGE_SIZE} one report can read. Nothing was published.`);
          }
          await recordCount(db, orgId, runId, orders, pages);
          if (mustConfirm) {
            await askConfirmation(
              db,
              orgId,
              runId,
              `This report would cover ${months} months (${periodWords(year, months)}), longer than the usual 12: ` +
                `${orders.toLocaleString("en-US")} orders read in ${pages} page${pages === 1 ? "" : "s"}. Run it?`,
            );
          } else {
            await setRunStatus(db, orgId, runId, "reading", pages > 0 ? `reading orders (page 1 of ${pages})` : "computing totals");
          }
          return { orders, pages };
        }),
      );
      if (!counted.ok) return end(counted.status);
      const { pages } = counted.value;

      // 1a'. Step 14: wait for the user's answer (tasks/update sends it). While
      //      it waits, the instance is suspended and costs nothing.
      if (mustConfirm) {
        let answer;
        try {
          answer = await step.waitForEvent<{ userId: string; requestId: string; answer: "yes" | "no" }>("wait for confirmation", {
            type: CONFIRMATION_EVENT,
            timeout: CONFIRMATION_TIMEOUT,
          });
        } catch {
          // No answer in time: cancelled, nothing read. Idempotent (an ended run never changes).
          await step.do("mark not confirmed", DB_STEP, () =>
            forTenant({ orgId, placement: {} }, (db) => cancelRun(db, orgId, runId, userId, NOT_CONFIRMED(months))),
          );
          return end("cancelled");
        }
        const payload = ConfirmationPayloadSchema.safeParse(answer.payload);
        if (!payload.success) throw new NonRetryableError("The confirmation was not in the expected shape. Nothing was read or published.");
        // The answer must come from the person who started the run (checked
        // when tasks/update recorded it, and again here against the record),
        // and inRun re-checks that they are STILL a member: removed while the
        // task waited means the run stops ("refused", shown as cancelled).
        const applied = await step.do("apply confirmation", DB_STEP, () =>
          inRun(p, runId, async (db, run): Promise<"yes" | "no"> => {
            if (payload.data.userId !== userId || run.confirmed_by !== userId || run.confirm_answer !== payload.data.answer) {
              throw new NonRetryableError("The confirmation does not match the person who started this report. Nothing was read or published.");
            }
            if (payload.data.answer === "no") {
              await cancelRun(db, orgId, runId, userId, DECLINED(months));
              return "no";
            }
            await setRunStatus(db, orgId, runId, "reading", pages > 0 ? `reading orders (page 1 of ${pages})` : "computing totals");
            return "yes";
          }),
        );
        if (!applied.ok) return end(applied.status);
        if (applied.value === "no") return end("cancelled");
      }

      // 1b. One step per page. Each returns only its count and where it
      //     ended (a few bytes): the page's totals are stored on the run in
      //     Neon, because a step result has a size limit and raw rows have no
      //     business in the Workflow's saved state. Idempotent: a retried page
      //     starts from the same saved cursor and overwrites its own entry.
      let after: PageCursor | null = null;
      for (let page = 1; page <= pages; page++) {
        const cursor: PageCursor | null = after;
        const next = page < pages ? `reading orders (page ${page + 1} of ${pages})` : "computing totals";
        const read: Guarded<PageRead> = await step.do(`read orders page ${page}`, DB_STEP, (): Promise<Guarded<PageRead>> =>
          inRun(p, runId, (db) => readOrdersPage(db, orgId, runId, year, page, cursor, next, months)),
        );
        if (!read.ok) return end(read.status);
        after = read.value.last;
      }

      // 2. Add the pages up into totals by month, product and customer.
      //    Idempotent: reads the page totals and overwrites the three totals.
      const computed = await step.do("compute totals", DB_STEP, () =>
        inRun(p, runId, (db) => computeTotals(db, orgId, runId, year, "saving the report", months)),
      );
      if (!computed.ok) return end(computed.status);
      const summary = computed.value;

      // 3. Save the report: an UPSERT on (company, run id), so a retry
      //    updates the same row and there is never a second report.
      const saved = await step.do("save report", DB_STEP, () =>
        inRun(p, runId, (db) => saveReport(db, orgId, runId, userId, summary, "marking it ready for approval")),
      );
      if (!saved.ok) return end(saved.status);

      // 4. Mark it ready. Idempotent: sets the same status again.
      const marked = await step.do("mark awaiting approval", DB_STEP, () =>
        inRun(p, runId, (db) => setRunStatus(db, orgId, runId, "awaiting_approval", "waiting for an admin to approve")),
      );
      if (!marked.ok) return end(marked.status);

      // 5. Wait for approve_report's event. While it waits, the instance is
      //    SUSPENDED: no code runs and no CPU is used or billed; Cloudflare
      //    only keeps its saved step results. The event (or the timeout)
      //    wakes it, run() is replayed, steps 1 to 4 return their saved
      //    results without touching Neon, and execution carries on here.
      let approval;
      try {
        approval = await step.waitForEvent<{ approverId: string; requestId: string }>("wait for approval", {
          type: APPROVAL_EVENT,
          timeout: APPROVAL_TIMEOUT,
        });
      } catch {
        // No approval in time: the run ends "expired" and nothing is published.
        // Idempotent: an ended run is never changed again.
        await step.do("mark expired", DB_STEP, () =>
          forTenant({ orgId, placement: {} }, (db) => setRunStatus(db, orgId, runId, "expired", "no approval in time")),
        );
        return end("expired", summary);
      }
      const payload = ApprovalPayloadSchema.safeParse(approval.payload);
      if (!payload.success) throw new NonRetryableError("The approval event was not in the expected shape. Nothing was published.");
      const { approverId } = payload.data;

      // 6. Publish, but only after re-checking, NOW, in the database:
      //    the starter is still a member (inRun), and the approver is still an
      //    admin of THIS company. The approval may be days old, and either
      //    person may have been removed or demoted since. If the right is
      //    gone, the run ends "refused" with the reason and nothing is
      //    published. Idempotent: an already-published report is left as is.
      const published = await step.do("publish report", PUBLISH_STEP, () =>
        inRun(p, runId, async (db, run): Promise<ReportStatus> => {
          if (run.approved_by !== approverId) {
            throw new NonRetryableError("The approval event does not match the approval recorded for this run. Nothing was published.");
          }
          const approverRole = await currentRole(env.AUTH_DB, orgId, approverId);
          if (approverRole !== "admin") {
            await refuseRun(db, orgId, runId, approverRole === null ? APPROVER_REMOVED : APPROVER_DEMOTED);
            return "refused";
          }
          await publishReport(db, orgId, runId);
          return "published";
        }),
      );
      return end(published.ok ? published.value : published.status, summary);
    } catch (err) {
      // A step ran out of retries (or failed for good): record it, so
      // get_report_status can say which step failed and what to do. The
      // step label on the run still names the step that failed. The reason
      // is worked out here, from the error, because the engine's own error
      // for the instance doesn't carry our message.
      const reason = plainFailure(err);
      await step.do("mark failed", DB_STEP, () => forTenant({ orgId, placement: {} }, (db) => failRun(db, orgId, runId, userId, reason)));
      throw err;
    }
  }
}
