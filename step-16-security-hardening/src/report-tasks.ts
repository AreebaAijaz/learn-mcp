import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { recordAudit } from "./audit";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import {
  cancelRun,
  CONFIRMATION_EVENT,
  FINAL_STATUSES,
  getReportTables,
  getRun,
  periodStart,
  recordConfirmation,
  undoConfirmation,
  type ReportRun,
  type ReportSummary,
  type ReportTables,
} from "./reports";
import { hasScope, SCOPES } from "./scopes";
import { currentRole, tenantWorkflowId, type TenantContext } from "./tenant";
import { asData } from "./text";

// THE MCP TASKS EXTENSION (io.modelcontextprotocol/tasks) for year-end sales
// reports (step 14).
//
// Neither @modelcontextprotocol/server 2.4.0 nor agents 0.35.0 has a
// server-side runtime for the 2026-07-28 Tasks extension (the SDK keeps the
// 2025-11-25 task TYPES, "with no SDK runtime"), so this module implements
// the extension's three methods itself, following the ext-tasks spec
// (specification/2026-07-28/tasks.md):
//
//   tools/call generate_sales_report  -> CreateTaskResult (resultType "task")
//   tasks/get    { taskId }           -> the task, mapped from Neon + the Workflow
//   tasks/update { taskId, inputResponses } -> the user's answer to input_required
//   tasks/cancel { taskId }           -> ends the run and terminates its Workflow
//
// THE TASK HANDLE IS THE WORKFLOW INSTANCE ID, org-<orgId>-run-<runId>.
// Nothing about a task is kept in this Worker's memory: every call reads the
// run's row in Neon (as the caller's company, under row-level security) and,
// for a run that hasn't ended, the Workflow instance's status. So any copy of
// the stateless Worker can answer for any task.
//
// OWNERSHIP. A task ID is parsed, and its company must be the CALLER's
// company (from the verified token); otherwise the run is never looked up and
// its instance never addressed. Then the run is looked up in the caller's
// company. Another company's task, an unknown task, and (inside the company) a
// task the caller may not see all get the SAME answer: -32602 "Task not found".
//   - tasks/get and tasks/cancel: the person who started it, or a company admin;
//   - tasks/update: only the person who started it (it is their question).

/** The extension's identifier, in capabilities and per-request client capabilities. */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** Suggested polling interval: a report step takes a second or two. */
export const POLL_INTERVAL_MS = 3000;
/** How long the server promises to keep a task: the run's row stays in Neon, so a week. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The full tables can be long; a task result carries at most this many rows of each. */
export const MAX_RESULT_ROWS = 200;

const NOT_FOUND = "Failed to retrieve task: Task not found";
const STARTER_REMOVED_WHILE_WAITING =
  "The person who started this report was removed from the company while it waited for their confirmation, so it was cancelled. Nothing was read, saved or published.";

/** Did this request's client declare the Tasks extension (per-request capabilities)? */
export function clientSupportsTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return caps?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** "org-<orgId>-run-<RUNID>" -> its parts, or null for anything else. */
export function parseTaskId(taskId: string): { orgId: string; runId: string } | null {
  const m = /^org-([A-Za-z0-9_-]{1,64})-run-([A-Z0-9]{10})$/.exec(taskId);
  return m ? { orgId: m[1]!, runId: m[2]! } : null;
}

// --- The task's view: one shape for tasks/get, the fallback tool and the widget ------

export type TaskState = "working" | "input_required" | "completed" | "failed" | "cancelled";

export const TaskViewSchema = z.object({
  run_id: z.string().describe("The run code, for get_report_status and approve_report."),
  task_id: z.string().describe("The Tasks extension handle (the Workflow instance ID)."),
  year: z.number(),
  months: z.number().describe("Months covered, ending 31 December of year."),
  from: z.string().describe("First day covered, YYYY-MM-DD."),
  state: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  report_status: z.string().describe("The run's own status (queued, reading, ..., awaiting_approval, published)."),
  finished: z.boolean().describe("True once the state is completed, failed or cancelled. Stop checking then."),
  progress: z.object({
    percent: z.number().describe("0 to 100, from the Workflow's real stages."),
    step: z.string().describe("What the Workflow is doing now."),
    pages_done: z.number(),
    pages_total: z.number().nullable(),
    orders: z.number().nullable(),
  }),
  message: z.string().describe("One sentence on where the task is, safe to pass on to the user."),
  confirmation: z.object({ key: z.string(), question: z.string() }).nullable().describe("Set while the task waits for the user to confirm."),
  report: z
    .object({
      summary: z.unknown(),
      totals_by_month: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.string() })),
      totals_by_product: z.array(z.object({ product: z.string(), orders: z.number(), revenue: z.string() })),
      totals_by_customer: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.string() })),
      more_products: z.number().describe("Products left out of the list (0 when it is complete)."),
      more_customers: z.number().describe("Customers left out of the list (0 when it is complete)."),
    })
    .nullable()
    .describe("The saved report, once the task has completed."),
  reason: z.string().nullable().describe("Why it failed or was cancelled, in plain words."),
  next_step: z.string().describe("What to do next."),
});
export type TaskView = z.infer<typeof TaskViewSchema>;

/** The Workflow instance's status, or null if it can't be read just now. */
async function instanceStatus(orgId: string, runId: string): Promise<InstanceStatus | null> {
  try {
    return await (await env.SALES_REPORT.get(tenantWorkflowId({ orgId }, runId))).status();
  } catch {
    return null;
  }
}

/** Percent done from real stages: count (1) + one per page + compute (1) + save (1). */
function percentDone(run: ReportRun, state: TaskState): number {
  if (state === "completed") return 100;
  const pages = run.pages_total ?? 0;
  const units = pages + 3;
  let done = 0;
  if (run.status === "awaiting_confirmation") done = 1;
  else if (run.status === "reading") done = 1 + run.pages_done;
  else if (run.status === "computing") done = 1 + pages + 1;
  else if (run.status === "saved") done = 1 + pages + 2;
  return Math.min(99, Math.round((done / units) * 100));
}

function money(pkr: string): string {
  return `PKR ${Number(pkr).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function summaryLine(s: ReportSummary): string {
  const parts = [`${s.orders} orders worth ${money(s.revenue)} from ${s.customers} customers across ${s.products} products`];
  if (s.best_month) parts.push(`best month ${s.best_month.month} (${money(s.best_month.revenue)})`);
  if (s.top_product) parts.push(`top product ${s.top_product.name} (${money(s.top_product.revenue)})`);
  if (s.top_customer) parts.push(`top customer ${s.top_customer.name} (${money(s.top_customer.revenue)})`);
  return parts.join("; ");
}

/**
 * Maps the run's row (and, while it runs, the Workflow instance) to a task
 * state. The row is the truth for what the steps did; the instance says
 * whether the engine gave up on the run (errored after its retries, or
 * terminated) before a step could record it.
 */
export function mapState(run: ReportRun, instance: InstanceStatus | null): { state: TaskState; reason: string | null } {
  if (run.status === "cancelled") return { state: "cancelled", reason: run.cancelled_reason };
  if (run.status === "failed") return { state: "failed", reason: run.failure_reason ?? "A step kept failing after all its retries." };
  // A run refused before its report was saved (the starter was removed) was
  // stopped, not finished. Refused AT PUBLISH means the report itself is done.
  if (run.status === "refused") return run.summary ? { state: "completed", reason: run.publish_refused_reason } : { state: "cancelled", reason: run.publish_refused_reason };
  if (["awaiting_approval", "publishing", "published", "expired"].includes(run.status)) return { state: "completed", reason: null };
  if (instance?.status === "errored") {
    const db = instance.error && /database could not be reached/i.test(instance.error.message);
    return { state: "failed", reason: db ? "The sales database could not be reached, even after several retries." : "A step kept failing after all its retries." };
  }
  if (instance?.status === "terminated") return { state: "cancelled", reason: "The run was stopped by an operator before it finished. Nothing was published." };
  if (run.status === "awaiting_confirmation" && run.confirm_answer === null) return { state: "input_required", reason: null };
  return { state: "working", reason: null };
}

/** Builds the view, reading the saved tables only for a completed task. */
export async function buildView(tenant: TenantContext, run: ReportRun, instance: InstanceStatus | null): Promise<TaskView> {
  const { state, reason } = mapState(run, instance);
  const finished = state === "completed" || state === "failed" || state === "cancelled";
  const pct = percentDone(run, state);
  const step = run.current_step ?? run.status;

  let report: TaskView["report"] = null;
  if (state === "completed" && run.summary) {
    const tables: ReportTables | null = await forTenant(tenant, (db) => getReportTables(db, tenant.orgId, run.run_id), { readOnly: true });
    const t = tables ?? { totals_by_month: [], totals_by_product: [], totals_by_customer: [] };
    report = {
      summary: run.summary,
      totals_by_month: t.totals_by_month,
      totals_by_product: t.totals_by_product.slice(0, MAX_RESULT_ROWS),
      totals_by_customer: t.totals_by_customer.slice(0, MAX_RESULT_ROWS),
      more_products: Math.max(0, t.totals_by_product.length - MAX_RESULT_ROWS),
      more_customers: Math.max(0, t.totals_by_customer.length - MAX_RESULT_ROWS),
    };
  }

  let message: string;
  let next: string;
  switch (state) {
    case "working":
      message =
        run.status === "reading" && run.pages_total
          ? `Reading orders: ${run.pages_done} of ${run.pages_total} pages done (${pct}%).`
          : `Working: ${step} (${pct}%).`;
      next = "Wait a few seconds and check again.";
      break;
    case "input_required":
      message = run.confirm_message ?? "Waiting for you to confirm the report size.";
      next = "Answer the confirmation (tasks/update). Saying no cancels the report.";
      break;
    case "completed":
      message = run.summary ? `Report ready for ${run.months} months to December ${run.year}: ${summaryLine(run.summary)}.` : "Report ready.";
      next =
        run.status === "awaiting_approval"
          ? "A company admin can approve it with approve_report to publish it."
          : run.status === "published"
            ? `Published at ${run.published_at}.`
            : run.status === "refused"
              ? `Not published: ${run.publish_refused_reason}`
              : run.status === "expired"
                ? "No admin approved it in time, so it was not published."
                : "Publishing.";
      break;
    case "failed":
      message = `Failed at "${step}": ${reason}`;
      next = "Start a new report. This run will not continue, and nothing from it was published.";
      break;
    case "cancelled":
      message = `Cancelled: ${reason}`;
      next = "Start a new report if one is still needed.";
      break;
  }

  return {
    run_id: run.run_id,
    task_id: tenantWorkflowId(tenant, run.run_id),
    year: run.year,
    months: run.months,
    from: periodStart(run.year, run.months),
    state,
    report_status: run.status,
    finished,
    progress: { percent: pct, step, pages_done: run.pages_done, pages_total: run.pages_total, orders: run.orders_counted },
    message,
    confirmation: state === "input_required" && run.confirm_key ? { key: run.confirm_key, question: message } : null,
    report,
    reason,
    next_step: next,
  };
}

/** The view as text for the model: a few lines, the tables only as counts (customer and product names are data). */
export function viewText(v: TaskView): string {
  const lines = [`Report run ${v.run_id} (${v.months} months to December ${v.year}): ${v.state.replace("_", " ")}.`, v.message, v.next_step];
  if (v.report) {
    lines.push(
      `The full tables (${v.report.totals_by_month.length} months, ${v.report.totals_by_product.length + v.report.more_products} products, ` +
        `${v.report.totals_by_customer.length + v.report.more_customers} customers) are in the structured result.`,
    );
  }
  const text = lines.join("\n");
  return v.report ? asData(text) : text;
}

/** The task's final CallToolResult: what generate_sales_report returns once the report is saved. */
export function completedResult(v: TaskView) {
  return { content: [{ type: "text" as const, text: viewText(v) }], structuredContent: v, isError: false };
}

// --- Looking a task up, as the caller --------------------------------------------------

type Need = "see" | "answer";

/**
 * The caller's run behind a task ID, or a "Task not found" protocol error.
 * The company check comes FIRST: another company's ID is refused without
 * reading anything or addressing its Workflow instance.
 */
async function runForTask(tenant: TenantContext, taskId: string, need: Need): Promise<ReportRun> {
  const parts = parseTaskId(taskId);
  if (!parts || parts.orgId !== tenant.orgId) throw new ProtocolError(ProtocolErrorCode.InvalidParams, NOT_FOUND);
  let run: ReportRun | null;
  try {
    run = await forTenant(tenant, (db) => getRun(db, tenant.orgId, parts.runId), { readOnly: true });
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not be reached just now. Try again in a few seconds.");
  }
  if (!run) throw new ProtocolError(ProtocolErrorCode.InvalidParams, NOT_FOUND);
  const mine = run.requested_by === tenant.userId;
  const allowed = need === "answer" ? mine : mine || tenant.role === "admin";
  if (!allowed) throw new ProtocolError(ProtocolErrorCode.InvalidParams, NOT_FOUND);
  return run;
}

/**
 * Ends a run as cancelled in Neon FIRST (every Workflow step re-checks the run
 * and does nothing once it has ended), then terminates its instance so it
 * stops for good. Terminating an instance that has already finished fails
 * harmlessly. Returns whether this call cancelled it.
 */
export async function cancelReportRun(orgId: string, runId: string, by: string, reason: string): Promise<boolean> {
  const cancelled = await forTenant({ orgId, placement: {} }, (db) => cancelRun(db, orgId, runId, by, reason));
  try {
    const instance = await env.SALES_REPORT.get(tenantWorkflowId({ orgId }, runId));
    const { status } = await instance.status();
    if (!["complete", "errored", "terminated"].includes(status)) await instance.terminate();
  } catch (err) {
    // Not found or already finished: nothing more to stop.
    console.error("report instance terminate skipped", { error: err instanceof Error ? err.name : "unknown" });
  }
  return cancelled;
}

/**
 * Authority at run time, for a task waiting on its starter: if the starter is
 * no longer a member, the question can never be answered, so the task is
 * cancelled with a reason (and its instance terminated) instead of waiting.
 */
async function cancelIfStarterRemoved(tenant: TenantContext, run: ReportRun): Promise<ReportRun> {
  if (run.status !== "awaiting_confirmation") return run;
  if ((await currentRole(env.AUTH_DB, tenant.orgId, run.requested_by)) !== null) return run;
  await cancelReportRun(tenant.orgId, run.run_id, run.requested_by, STARTER_REMOVED_WHILE_WAITING);
  return (await forTenant(tenant, (db) => getRun(db, tenant.orgId, run.run_id), { readOnly: true })) ?? run;
}

/**
 * The current view of a run, as the caller (for the fallback tool and the
 * widget, which take a run code). null = not found for this caller.
 */
export async function viewForRun(tenant: TenantContext, runId: string): Promise<TaskView | null> {
  let run = await forTenant(tenant, (db) => getRun(db, tenant.orgId, runId), { readOnly: true });
  if (!run || !(run.requested_by === tenant.userId || tenant.role === "admin")) return null;
  run = await cancelIfStarterRemoved(tenant, run);
  const instance = FINAL_STATUSES.includes(run.status) ? null : await instanceStatus(tenant.orgId, runId);
  return buildView(tenant, run, instance);
}

/**
 * The one cancel path, shared by tasks/cancel and the cancel_report fallback
 * tool. The caller has already been checked (company, then starter or admin).
 * Only a run still working or waiting for its confirmation is cancelled: a
 * terminal one (report saved, published, failed or already cancelled) never
 * changes. Returns whether this call cancelled it and the state it is in.
 */
export async function cancelForCaller(tenant: TenantContext, run: ReportRun): Promise<{ cancelled: boolean; state: TaskState }> {
  const { state } = mapState(run, null);
  if (state !== "working" && state !== "input_required") return { cancelled: false, state };
  const who = run.requested_by === tenant.userId ? "the person who started it" : "a company admin";
  const cancelled = await cancelReportRun(tenant.orgId, run.run_id, tenant.userId, `Cancelled by ${who} before it finished. Nothing was saved or published.`);
  return { cancelled, state: cancelled ? "cancelled" : state };
}

/** Cancels every task waiting on `userId` in this company (remove_member calls it). */
export async function cancelWaitingTasksOf(tenant: TenantContext, userId: string): Promise<number> {
  const runs = await forTenant(
    tenant,
    (db) =>
      db.query<{ run_id: string }>(`SELECT run_id FROM reports WHERE org_id = $1 AND requested_by = $2 AND status = 'awaiting_confirmation'`, [
        tenant.orgId,
        userId,
      ]),
    { readOnly: true },
  );
  let n = 0;
  for (const { run_id } of runs) if (await cancelReportRun(tenant.orgId, run_id, userId, STARTER_REMOVED_WHILE_WAITING)) n++;
  return n;
}

// --- The Task object on the wire ---------------------------------------------------------

/** The Task fields every response carries. */
function taskBase(run: ReportRun, v: TaskView) {
  return {
    taskId: v.task_id,
    status: v.state,
    statusMessage: v.message,
    createdAt: run.created_at,
    lastUpdatedAt: run.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/** A DetailedTask for tasks/get: input requests, the result or the error, by status. */
export function detailedTask(run: ReportRun, v: TaskView) {
  const base = taskBase(run, v);
  switch (v.state) {
    case "input_required":
      return {
        ...base,
        inputRequests: {
          [v.confirmation!.key]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: v.confirmation!.question,
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean", title: `Yes, run the ${v.months}-month report` } },
                required: ["confirm"],
              },
            },
          },
        },
      };
    case "completed":
      return { ...base, result: completedResult(v) };
    case "failed":
      // A Workflow that errored after its retries: an internal error, with the
      // plain reason the model can pass on (also in statusMessage).
      return { ...base, error: { code: ProtocolErrorCode.InternalError, message: v.reason ?? "The report failed." } };
    default:
      return base;
  }
}

/** The CreateTaskResult generate_sales_report returns at once. */
export function createTaskResult(run: ReportRun, v: TaskView) {
  return {
    resultType: "task" as const,
    ...taskBase(run, v),
    // Not part of the Task shape, but allowed on a result: a client that
    // shows text gets a sentence instead of nothing.
    content: [{ type: "text" as const, text: `Report task ${v.task_id} started (run ${v.run_id}). ${v.message}` }],
  };
}

// --- tasks/get, tasks/update, tasks/cancel ------------------------------------------------

const TaskIdParams = z.object({ taskId: z.string().min(1).max(200) }).passthrough();
// The SDK lifts the reserved `inputResponses` param out of every request and
// hands it to the handler as ctx.mcpReq.inputResponses (bare ElicitResult
// entries only), so the params schema sees just the task id.
const UpdateParams = z.object({ taskId: z.string().min(1).max(200) }).passthrough();
const ConfirmAnswer = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean() }).partial().optional() }).passthrough();
const Ack = z.object({}).passthrough();

/** Spec: a client that didn't declare the extension gets -32021 on every tasks/* call. */
function requireTasksCapability(ctx: ServerContext): void {
  if (!clientSupportsTasks(ctx)) {
    throw new ProtocolError(-32021 as ProtocolErrorCode, "Missing required client capability", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
}

/**
 * Step 16: answering or cancelling a task changes a report, so it needs the
 * write scope. The SDK's per-tool scope hook covers tools/call, resources/read
 * and prompts/get only, so these two handlers check it themselves.
 */
function requireWriteScope(tenant: TenantContext): void {
  if (!hasScope(tenant.scopes, SCOPES.write)) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `This app was not given the ${SCOPES.write} scope, so it can't change a report. Connect again and allow changes.`);
  }
}

/** Adds the extension to the server's capabilities and serves its three methods for THIS request's tenant. */
export function registerReportTasks(server: McpServer, tenant: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: TaskIdParams, result: Ack }, async ({ taskId }, ctx) => {
    requireTasksCapability(ctx);
    let run = await runForTask(tenant, taskId, "see");
    run = await cancelIfStarterRemoved(tenant, run);
    const instance = FINAL_STATUSES.includes(run.status) ? null : await instanceStatus(tenant.orgId, run.run_id);
    const view = await buildView(tenant, run, instance);
    return { resultType: "complete", ...detailedTask(run, view) };
  });

  server.server.setRequestHandler("tasks/update", { params: UpdateParams, result: Ack }, async ({ taskId }, ctx) => {
    requireTasksCapability(ctx);
    requireWriteScope(tenant);
    const inputResponses: Record<string, unknown> = ctx.mcpReq.inputResponses ?? {};
    // Only the person who started it, in its own company. The role was
    // re-read from D1 for THIS request, so a removed user never gets here
    // (their token no longer resolves to a member).
    const run = await runForTask(tenant, taskId, "answer");
    const raw = run.confirm_key ? inputResponses[run.confirm_key] : undefined;
    // Spec: responses to keys that aren't outstanding are ignored.
    if (raw === undefined || run.status !== "awaiting_confirmation" || run.confirm_answer !== null) return { resultType: "complete" };
    const parsed = ConfirmAnswer.safeParse(raw);
    if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to "${run.confirm_key}" must be an elicitation result with content { confirm: true or false }.`);
    const answer = parsed.data.action === "accept" && parsed.data.content?.confirm === true ? "yes" : "no";
    // Still a member, NOW (D1), not just when the token was issued.
    if ((await currentRole(env.AUTH_DB, tenant.orgId, tenant.userId)) === null) throw new ProtocolError(ProtocolErrorCode.InvalidParams, NOT_FOUND);

    const recorded = await forTenant(tenant, (db) => recordConfirmation(db, tenant.orgId, run.run_id, tenant.userId, answer));
    if (!recorded) return { resultType: "complete" };
    recordAudit(tenant, { actor: tenant.userId, tool: "tasks/update", result: "ok" });
    try {
      const instance = await env.SALES_REPORT.get(tenantWorkflowId(tenant, run.run_id));
      await instance.sendEvent({ type: CONFIRMATION_EVENT, payload: { userId: tenant.userId, requestId: tenant.requestId, answer } });
    } catch (err) {
      console.error("report confirmation event failed", { error: err instanceof Error ? err.name : "unknown", requestId: tenant.requestId });
      await forTenant(tenant, (db) => undoConfirmation(db, tenant.orgId, run.run_id, tenant.userId)).catch(() => {});
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered to the report just now. Send it again in a few seconds.");
    }
    return { resultType: "complete" };
  });

  server.server.setRequestHandler("tasks/cancel", { params: TaskIdParams, result: Ack }, async ({ taskId }, ctx) => {
    requireTasksCapability(ctx);
    requireWriteScope(tenant);
    const run = await runForTask(tenant, taskId, "see");
    // A terminal task never changes: a completed one (its report saved, maybe
    // awaiting approval) or one that already failed or was cancelled.
    await cancelForCaller(tenant, run);
    recordAudit(tenant, { actor: tenant.userId, tool: "tasks/cancel", result: "ok" });
    return { resultType: "complete" };
  });
}
