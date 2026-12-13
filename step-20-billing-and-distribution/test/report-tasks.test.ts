import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mapState, TASKS_EXTENSION } from "../src/report-tasks";
import type { ReportRun } from "../src/reports";
import { tenantWorkflowId } from "../src/tenant";
import { callConfirmed, callTool, callToolEliciting, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { putOnPlan } from "./helpers/billing";
import { asOwnerFor } from "./helpers/owner";

// STEP 14: generate_sales_report as an MCP task (io.modelcontextprotocol/tasks).
//
// Every task here is started through the real tools/call, polled with the
// real tasks/get, and answered or cancelled with tasks/update and
// tasks/cancel, all over /mcp with a signed-in user's token, as a Tasks
// client would. The report runs in the real Workflows engine against the
// Neon test database; the Workflows test helpers only watch the instances,
// skip retry delays and (in one test) inject a failure. One test per line of
// the step's submission checklist, plus the regression check on totals.

vi.setConfig({ testTimeout: 300_000 });

/** A client that declared the Tasks extension in its per-request capabilities. */
const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };

/** Company A gets the demo data plus extra 2026 orders, so a 12-month report spans several pages. */
const EXTRA_ORDERS = 450;

let adminA: Connection;
let adminB: Connection;

beforeAll(async () => {
  [adminA, adminB] = await Promise.all([connectNewUser("Task A Admin"), connectNewUser("Task B Admin")]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
  await asOwnerFor(adminA.orgId, async (q) => {
    const customers = (await q("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id", [adminA.orgId])).map((r) => r.customer_id);
    const products = await q("SELECT product_id, list_price FROM products WHERE org_id = $1 ORDER BY product_id", [adminA.orgId]);
    const rows = Array.from({ length: EXTRA_ORDERS }, (_, i) => ({
      id: `SO-${800000 + i}`,
      customer: customers[i % customers.length],
      date: `2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
      product: products[(i * 7) % products.length].product_id,
      price: products[(i * 7) % products.length].list_price,
      quantity: (i % 5) + 1,
    }));
    await q(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, r->>'id', (r->>'customer')::bigint, (r->>'date')::date FROM jsonb_array_elements($2::jsonb) r`,
      [adminA.orgId, JSON.stringify(rows)],
    );
    await q(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, r->>'id', (r->>'product')::bigint, (r->>'quantity')::int, (r->>'price')::numeric FROM jsonb_array_elements($2::jsonb) r`,
      [adminA.orgId, JSON.stringify(rows)],
    );
  });
  // Step 20: a paid plan, so a year-long report is a small share of the month and needs no cost confirmation
  // (test/billing.test.ts covers that confirmation on the free plan).
  await Promise.all([putOnPlan(adminA.orgId, "pro"), putOnPlan(adminB.orgId, "pro")]);
});

let introspector: WorkflowIntrospector | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await introspector?.dispose();
  introspector = undefined;
});

async function watch(extra: (m: Parameters<Parameters<WorkflowIntrospector["modifyAll"]>[0]>[0]) => Promise<void> = async () => {}) {
  introspector = await introspectWorkflow(env.SALES_REPORT);
  await introspector.modifyAll(async (m) => {
    await m.disableRetryDelays();
    await extra(m);
  });
  return introspector;
}

async function onlyInstance() {
  const instances = await introspector!.get();
  expect(instances).toHaveLength(1);
  return instances[0]!;
}

const newInA = (name: string, role: "member" | "admin" = "member") => connectNewUser(name, { joinOrgId: adminA.orgId, role });

// `any`: raw JSON-RPC messages off the wire; the tests check their shape.
const generate = (who: Connection, args: Record<string, unknown> = {}, caps: Record<string, unknown> = TASKS): Promise<any> =>
  rpc(who, "tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report", caps);
const taskGet = (who: Connection, taskId: string, caps: Record<string, unknown> = TASKS): Promise<any> => rpc(who, "tasks/get", { taskId }, taskId, caps);
const taskCancel = (who: Connection, taskId: string): Promise<any> => rpc(who, "tasks/cancel", { taskId }, taskId, TASKS);
const taskUpdate = (who: Connection, taskId: string, inputResponses: Record<string, unknown>): Promise<any> =>
  rpc(who, "tasks/update", { taskId, inputResponses }, taskId, TASKS);
const yes = { confirm_size: { action: "accept", content: { confirm: true } } };

/** Starts a task and returns its ID (checking the CreateTaskResult). */
async function startTask(who: Connection, args: Record<string, unknown> = { year: 2026 }): Promise<string> {
  const message = await generate(who, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.resultType).toBe("task");
  return message.result.taskId;
}

/** tasks/get's result (asserting it is not an error). */
async function task(who: Connection, taskId: string): Promise<any> {
  const message = await taskGet(who, taskId);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  return message.result;
}

const runIdOf = (taskId: string) => taskId.slice(-10);
const reportRow = (orgId: string, runId: string) =>
  asOwnerFor(orgId, (q) => q("SELECT status, cancelled_reason, published_at, months FROM reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).then((r) => r[0]);
const removeFromA = (who: Connection) =>
  env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(who.userId, adminA.orgId).run();

/** One independent aggregate over company A's orders in [from, to), grouped by `key` (SQL written here, not in src/). */
const independent = (key: "customer" | "product" | "month", from: string, to: string) =>
  asOwnerFor(adminA.orgId, (q) =>
    q(
      `SELECT ${key === "month" ? "to_char(o.order_date, 'YYYY-MM')" : key === "customer" ? "c.name" : "p.name"} AS k,
              count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price) AS total
         FROM orders o
         JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         JOIN products p    ON p.org_id = o.org_id AND p.product_id = i.product_id
        WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
        GROUP BY 1 ORDER BY sum(i.quantity * i.unit_price) DESC, 1`,
      [adminA.orgId, from, to],
    ),
  ).then((rows) => rows.map((r) => ({ k: r.k as string, orders: r.orders as number, revenue: Number(r.total).toFixed(2) })));

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The report a completed task returned must equal the independent aggregate, every row and every leader. */
async function expectReportMatchesSql(report: any, from: string, to: string, months: number) {
  const [byCustomer, byProduct, byMonth] = await Promise.all([independent("customer", from, to), independent("product", from, to), independent("month", from, to)]);
  expect(report.more_products).toBe(0);
  expect(report.more_customers).toBe(0);
  expect(report.totals_by_customer.map((c: any) => ({ k: c.customer, orders: c.orders, revenue: c.revenue }))).toEqual(byCustomer);
  expect(report.totals_by_product.map((p: any) => ({ k: p.product, orders: p.orders, revenue: p.revenue }))).toEqual(byProduct);
  expect(report.totals_by_month).toHaveLength(months);
  const nonEmpty = report.totals_by_month.filter((m: any) => m.orders > 0).map((m: any) => ({ k: m.month, orders: m.orders, revenue: m.revenue }));
  expect([...nonEmpty].sort((a, b) => Number(b.revenue) - Number(a.revenue) || a.k.localeCompare(b.k))).toEqual(byMonth);
  const total = byMonth.reduce((s, m) => s + Math.round(Number(m.revenue) * 100), 0);
  expect(report.summary).toMatchObject({
    revenue: (total / 100).toFixed(2),
    customers: byCustomer.length,
    products: byProduct.length,
    top_customer: { name: byCustomer[0]!.k, revenue: byCustomer[0]!.revenue },
    top_product: { name: byProduct[0]!.k, revenue: byProduct[0]!.revenue },
    best_month: { month: `${MONTHS[Number(byMonth[0]!.k.slice(5)) - 1]} ${byMonth[0]!.k.slice(0, 4)}`, revenue: byMonth[0]!.revenue },
  });
}

describe("capability negotiation", () => {
  it("advertises the Tasks extension in server/discover", async () => {
    const message = await rpc(adminA, "server/discover");
    expect(message.result.capabilities.extensions?.[TASKS_EXTENSION]).toEqual({});
  });

  it("never returns a task to a client that didn't declare the extension: it gets a plain result with a run code", async () => {
    await watch();
    const who = await newInA("Task No Caps");
    const message = await generate(who, { year: 2026 }, {});
    expect(message.result.resultType).not.toBe("task");
    expect(message.result.taskId).toBeUndefined();
    expect(message.result.structuredContent).toMatchObject({ state: "working", finished: false, months: 12 });
    expect(message.result.structuredContent.run_id).toMatch(/^[A-Z0-9]{10}$/);
    await (await onlyInstance()).waitForStepResult({ name: "mark awaiting approval" });
  });

  it("answers tasks/* from a client that didn't declare the extension with -32021", async () => {
    const message = await taskGet(adminA, tenantWorkflowId(adminA, "ZZZZZZZZZZ"), {});
    expect(message.error.code).toBe(-32021);
    expect(message.error.data.requiredCapabilities.extensions[TASKS_EXTENSION]).toEqual({});
  });
});

describe("a report task from start to completed", () => {
  it("returns a task handle at once (the Workflow instance ID), reports real progress, and completes with a report that equals an independent SQL aggregate over several pages", async () => {
    await watch();
    const starter = await newInA("Task Starter");
    const began = Date.now();
    const message = await generate(starter, { year: 2026 });
    expect(Date.now() - began).toBeLessThan(30_000);
    const created = message.result;
    expect(created).toMatchObject({ resultType: "task", status: "working", pollIntervalMs: 3000, ttlMs: expect.any(Number) });
    const runId = runIdOf(created.taskId);
    // The handle IS the Workflow instance ID, built from the verified company.
    expect(created.taskId).toBe(tenantWorkflowId(starter, runId));
    const instance = await onlyInstance();
    expect(instance).toBeTruthy();

    // Progress from real stages: percent never goes down, and a page count shows.
    const seen: Array<{ status: string; pct: number; msg: string }> = [];
    let done = false;
    void instance.waitForStepResult({ name: "mark awaiting approval" }).then(() => (done = true));
    while (!done) {
      const t = await task(starter, created.taskId);
      seen.push({ status: t.status, pct: Number(/\((\d+)%\)/.exec(t.statusMessage)?.[1] ?? (t.status === "completed" ? 100 : 0)), msg: t.statusMessage });
    }
    const pcts = seen.map((s) => s.pct);
    expect(pcts).toEqual([...pcts].sort((a, b) => a - b));
    expect(seen.every((s) => ["working", "completed"].includes(s.status))).toBe(true);

    const final = await task(starter, created.taskId);
    expect(final).toMatchObject({ resultType: "complete", taskId: created.taskId, status: "completed" });
    expect(final.result.isError).toBe(false);
    expect(final.result.structuredContent).toMatchObject({ run_id: runId, state: "completed", finished: true, months: 12, report_status: "awaiting_approval" });
    expect(final.result.structuredContent.progress.pages_total).toBeGreaterThanOrEqual(3);
    // REGRESSION (step 13's text-sort bug): the whole result against independent SQL.
    await expectReportMatchesSql(final.result.structuredContent.report, "2026-01-01", "2027-01-01", 12);
  });
});

describe("tenant isolation: another company's task ID", () => {
  it("is refused by tasks/get, tasks/cancel and tasks/update with the same answer as an unknown task, and the task carries on", async () => {
    await watch();
    const starter = await newInA("Task Isolation Starter");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });

    const unknownInB = tenantWorkflowId(adminB, "ZZZZZZZZZZ");
    const garbage = "not-a-task";
    for (const [name, call] of [
      ["get", (id: string) => taskGet(adminB, id)],
      ["cancel", (id: string) => taskCancel(adminB, id)],
      ["update", (id: string) => taskUpdate(adminB, id, yes)],
    ] as const) {
      const foreign = await call(taskId);
      const unknown = await call(unknownInB);
      const bad = await call(garbage);
      expect(foreign.error, name).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
      expect(unknown.error, name).toEqual(foreign.error);
      expect(bad.error, name).toEqual(foreign.error);
    }
    // Nothing happened to A's task: it still waits for its own starter.
    const t = await task(starter, taskId);
    expect(t.status).toBe("input_required");
    expect((await reportRow(adminA.orgId, runIdOf(taskId))).status).toBe("awaiting_confirmation");
    await taskCancel(starter, taskId);
  });

  it("inside the company: another member can't see or cancel it, an admin can see it, and only the starter may answer", async () => {
    await watch();
    const starter = await newInA("Task Owner");
    const colleague = await newInA("Task Colleague");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    await (await onlyInstance()).waitForStepResult({ name: "count orders" });

    expect((await taskGet(colleague, taskId)).error).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
    expect((await taskCancel(colleague, taskId)).error.code).toBe(-32602);
    expect((await task(adminA, taskId)).status).toBe("input_required");
    // An admin of the same company still can't answer the starter's question.
    expect((await taskUpdate(adminA, taskId, yes)).error).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
    expect((await taskUpdate(colleague, taskId, yes)).error.code).toBe(-32602);
    expect((await task(starter, taskId)).status).toBe("input_required");
    await taskCancel(starter, taskId);
  });
});

describe("cancellation", () => {
  it("terminates the Workflow run, shows cancelled with a reason, and nothing is saved or published afterwards", async () => {
    // Company A's year is 5 pages (a step each), so the cancel lands while it works.
    await watch();
    const starter = await newInA("Task Canceller");
    const taskId = await startTask(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "read orders page 1" });

    const ack = await taskCancel(starter, taskId);
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: "complete" });
    await instance.waitForStatus("terminated");
    const t = await task(starter, taskId);
    expect(t).toMatchObject({ status: "cancelled" });
    expect(t.statusMessage).toContain("Cancelled by the person who started it");
    // A cancelled task never changes again: a second cancel is acknowledged and changes nothing.
    expect((await taskCancel(starter, taskId)).error).toBeUndefined();

    // Nothing publishes later: the run can't be approved and has no report.
    const runId = runIdOf(taskId);
    expect(errorText(await callTool(adminA, "approve_report", { run_id: runId }))).toContain("has ended");
    const row = await reportRow(adminA.orgId, runId);
    expect(row).toMatchObject({ status: "cancelled", published_at: null });
    const [saved] = await asOwnerFor(adminA.orgId, (q) => q("SELECT summary FROM reports WHERE org_id = $1 AND run_id = $2", [adminA.orgId, runId]));
    expect(saved.summary).toBeNull();
  });

  it("an admin may cancel a member's running task", async () => {
    await watch();
    const starter = await newInA("Task Admin Cancel");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });
    expect((await taskCancel(adminA, taskId)).error).toBeUndefined();
    await instance.waitForStatus("terminated");
    expect((await task(starter, taskId)).statusMessage).toContain("a company admin");
  });
});

describe("cancel_report: the cancel fallback for clients without Tasks", () => {
  async function okTool(who: Connection, name: string, args: Record<string, unknown>): Promise<any> {
    const message = await callTool(who, name, args);
    expect(message.error, JSON.stringify(message.error)).toBeUndefined();
    expect(message.result.isError ?? false, JSON.stringify(message.result.content)).toBe(false);
    return message.result;
  }
  const accept = { confirm: { action: "accept", content: { confirm: true } } };
  /** cancel_report from a client that can show forms: the form is asked, then answered. Returns the final result. */
  async function confirmCancel(who: Connection, runId: string, response: Record<string, unknown> = accept): Promise<any> {
    const asked = await callToolEliciting(who, "cancel_report", { run_id: runId });
    expect(asked.error, JSON.stringify(asked.error)).toBeUndefined();
    expect(asked.result.resultType, JSON.stringify(asked.result)).toBe("input_required");
    const done = await callToolEliciting(who, "cancel_report", { run_id: runId }, { requestState: asked.result.requestState, inputResponses: response });
    expect(done.error, JSON.stringify(done.error)).toBeUndefined();
    expect(done.result.isError ?? false, JSON.stringify(done.result.content)).toBe(false);
    return done.result;
  }
  /** Starts a report the way a client without Tasks does and returns its run code. */
  async function startPlain(who: Connection): Promise<string> {
    const message = await generate(who, { year: 2026 }, {});
    expect(message.result.resultType).not.toBe("task");
    return message.result.structuredContent.run_id;
  }

  it("cancels a run while it works: terminates the Workflow, records a plain reason, and nothing is saved or published afterwards", async () => {
    await watch();
    const starter = await newInA("Fallback Canceller");
    const runId = await startPlain(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "read orders page 1" });

    const result = await confirmCancel(starter, runId.toLowerCase());
    expect(result.structuredContent).toMatchObject({ run_id: runId, cancelled: true, state: "cancelled", report_status: "cancelled" });
    expect(result.content[0].text).toContain("Cancelled by the person who started it");
    await instance.waitForStatus("terminated");

    // Nothing publishes afterwards: no report saved, approval refused, the row stays cancelled.
    expect(errorText(await callTool(adminA, "approve_report", { run_id: runId }))).toContain("has ended");
    const [row] = await asOwnerFor(adminA.orgId, (q) => q("SELECT status, cancelled_reason, summary, published_at FROM reports WHERE org_id = $1 AND run_id = $2", [adminA.orgId, runId]));
    expect(row).toMatchObject({ status: "cancelled", summary: null, published_at: null });
    expect(row.cancelled_reason).toContain("Nothing was saved or published");
    const view = await okTool(starter, "view_report_progress", { run_id: runId });
    expect(view.structuredContent).toMatchObject({ state: "cancelled", finished: true, report: null });

    // Idempotent: cancelling again changes nothing and says so.
    const again = await okTool(starter, "cancel_report", { run_id: runId });
    expect(again.structuredContent).toMatchObject({ cancelled: false, state: "cancelled" });
    expect(again.content[0].text).toContain("already cancelled");
  });

  it("cancels a run waiting in input_required (an admin may cancel a member's run)", async () => {
    await watch();
    const starter = await newInA("Fallback Waiting");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });
    expect((await task(starter, taskId)).status).toBe("input_required");

    const result = await confirmCancel(adminA, runIdOf(taskId));
    expect(result.structuredContent).toMatchObject({ cancelled: true, state: "cancelled" });
    expect(result.content[0].text).toContain("a company admin");
    await instance.waitForStatus("terminated");
    const t = await task(starter, taskId);
    expect(t.status).toBe("cancelled");
    expect(t.inputRequests).toBeUndefined();
    // The question is no longer outstanding: a late "yes" changes nothing.
    expect((await taskUpdate(starter, taskId, yes)).error).toBeUndefined();
    expect((await reportRow(adminA.orgId, runIdOf(taskId))).status).toBe("cancelled");
  });

  it("refuses another company's run exactly like an unknown run, and inside the company only the starter or an admin may cancel", async () => {
    await watch();
    const starter = await newInA("Fallback Isolation");
    const runId = await startPlain(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });

    const fromB = errorText(await callTool(adminB, "cancel_report", { run_id: runId }));
    expect(fromB).toContain("No report run");
    expect(fromB).toBe(errorText(await callTool(adminB, "cancel_report", { run_id: runId })));
    // Same answer as a code that exists nowhere (only the code itself differs).
    const unknown = errorText(await callTool(adminB, "cancel_report", { run_id: "ZZZZZZZZZZ" }));
    expect(fromB.replace(runId, "X")).toBe(unknown.replace("ZZZZZZZZZZ", "X"));
    // A client that can show forms is refused the same way, and never asked.
    const fromBForms = await callToolEliciting(adminB, "cancel_report", { run_id: runId });
    expect(fromBForms.result.resultType).not.toBe("input_required");
    expect(errorText(fromBForms)).toBe(fromB);
    // Another member of the same company gets that answer too.
    const other = await newInA("Fallback Other Member");
    expect(errorText(await callTool(other, "cancel_report", { run_id: runId })).replace(runId, "X")).toBe(unknown.replace("ZZZZZZZZZZ", "X"));

    // The run carries on untouched and finishes.
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    expect((await reportRow(adminA.orgId, runId)).status).toBe("awaiting_approval");
  });

  it("asks for confirmation in a form first, and changes nothing until the user accepts", async () => {
    await watch();
    const starter = await newInA("Fallback Confirm");
    const runId = await startPlain(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });

    const asked = (await callToolEliciting(starter, "cancel_report", { run_id: runId })).result;
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.confirm.method).toBe("elicitation/create");
    expect(asked.inputRequests.confirm.params.message).toContain(`run ${runId}`);
    expect(asked.inputRequests.confirm.params.message).toContain("Nothing will be saved or published");
    expect((await reportRow(adminA.orgId, runId)).status).not.toBe("cancelled");

    // The sealed answer is bound to the user who was asked: an admin can't replay it.
    const replay = await callToolEliciting(adminA, "cancel_report", { run_id: runId }, { requestState: asked.requestState, inputResponses: accept });
    expect(errorText(replay)).toContain("Nothing was cancelled");
    expect((await reportRow(adminA.orgId, runId)).status).not.toBe("cancelled");

    const done = (await callToolEliciting(starter, "cancel_report", { run_id: runId }, { requestState: asked.requestState, inputResponses: accept })).result;
    expect(done.structuredContent).toMatchObject({ cancelled: true, state: "cancelled", report_status: "cancelled" });
    await instance.waitForStatus("terminated");
  });

  it("changes nothing when the user declines, and the report carries on", async () => {
    await watch();
    const starter = await newInA("Fallback Decline");
    const runId = await startPlain(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });

    const declined = await confirmCancel(starter, runId, { confirm: { action: "decline" } });
    expect(declined.structuredContent).toMatchObject({ run_id: runId, cancelled: false });
    expect(declined.content[0].text).toContain("chose not to cancel");
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    expect((await reportRow(adminA.orgId, runId)).status).toBe("awaiting_approval");
  });

  it("gives a client that can't show forms a confirmation code and cancels nothing, and the report carries on", async () => {
    await watch();
    const starter = await newInA("Fallback No Forms");
    const runId = await startPlain(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });

    // Step 16: a client without forms now gets the two-call fallback: a
    // short code and nothing cancelled until a second call sends it back.
    const asked = (await callTool(starter, "cancel_report", { run_id: runId })).result;
    expect(asked.isError).toBeFalsy();
    expect(asked.structuredContent).toMatchObject({ run_id: runId, cancelled: false });
    expect(asked.structuredContent.confirmation_code).toMatch(/^[0-9A-Z]{1,10}-[0-9A-Z]{26}$/);
    expect(asked.content[0].text).toContain("Nothing has been cancelled yet");
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    expect((await reportRow(adminA.orgId, runId)).status).toBe("awaiting_approval");
  });

  it("leaves a finished run alone and says so: its saved report can still be approved and published, and a published run is left alone too", async () => {
    await watch();
    const starter = await newInA("Fallback Finished");
    const runId = await startPlain(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "mark awaiting approval" });

    const done = await okTool(starter, "cancel_report", { run_id: runId });
    expect(done.structuredContent).toMatchObject({ cancelled: false, state: "completed", report_status: "awaiting_approval" });
    expect(done.content[0].text).toContain("already finished");

    // Not terminated: the run still waits for approval, and publishes.
    await okTool(adminA, "approve_report", { run_id: runId });
    await instance.waitForStatus("complete");
    expect((await reportRow(adminA.orgId, runId)).status).toBe("published");

    const published = await okTool(adminA, "cancel_report", { run_id: runId });
    expect(published.structuredContent).toMatchObject({ cancelled: false, state: "completed", report_status: "published" });
    expect((await reportRow(adminA.orgId, runId)).status).toBe("published");
  });
});

describe("input_required: a report over 12 months asks to confirm its size", () => {
  it("waits with an elicitation form stating the size, then completes an 18-month report after tasks/update says yes", async () => {
    await watch();
    const starter = await newInA("Task Confirmer");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });

    const waiting = await task(starter, taskId);
    expect(waiting.status).toBe("input_required");
    const ask = waiting.inputRequests.confirm_size;
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.mode).toBe("form");
    expect(ask.params.message).toMatch(/18 months \(July 2025 to December 2026\).*\d+ orders read in \d+ pages/);
    expect(ask.params.requestedSchema.required).toEqual(["confirm"]);
    // Polling again shows the same request under the same key (spec: dedupe by key).
    expect((await task(starter, taskId)).inputRequests).toEqual(waiting.inputRequests);

    const ack = await taskUpdate(starter, taskId, yes);
    expect(ack.error).toBeUndefined();
    // A second answer to the same key is ignored (acknowledged, nothing sent).
    expect((await taskUpdate(starter, taskId, yes)).error).toBeUndefined();
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    const done = await task(starter, taskId);
    expect(done.status).toBe("completed");
    expect(done.result.structuredContent).toMatchObject({ months: 18, from: "2025-07-01" });
    await expectReportMatchesSql(done.result.structuredContent.report, "2025-07-01", "2027-01-01", 18);
  });

  it("is cancelled with a reason when the user says no, before any page is read", async () => {
    await watch();
    const starter = await newInA("Task Decliner");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });
    await taskUpdate(starter, taskId, { confirm_size: { action: "decline" } });
    await instance.waitForStatus("complete");
    const t = await task(starter, taskId);
    expect(t.status).toBe("cancelled");
    expect(t.statusMessage).toContain("You chose not to run this 18-month report");
    expect((await reportRow(adminA.orgId, runIdOf(taskId))).status).toBe("cancelled");
  });

  it("is cancelled when no one answers in time", async () => {
    await watch(async (m) => m.forceEventTimeout({ name: "wait for confirmation" }));
    const starter = await newInA("Task Timeout");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    await (await onlyInstance()).waitForStatus("complete");
    const t = await task(starter, taskId);
    expect(t.status).toBe("cancelled");
    expect(t.statusMessage).toContain("No one confirmed");
  });

  it("refuses months over the cap before starting anything", async () => {
    const who = await newInA("Task Too Long");
    expect(errorText(await generate(who, { year: 2026, months: 30 }))).toContain("months");
  });
});

describe("authority at run time: the starter removed while the task waits in input_required", () => {
  it("removed with remove_member: the task is cancelled at once with a reason and its run terminated", async () => {
    await watch();
    const starter = await newInA("Task Removed By Tool");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });
    expect((await task(starter, taskId)).status).toBe("input_required");

    const removed = await callConfirmed(adminA, "remove_member", { email: starter.email });
    expect(removed.result.isError ?? false, JSON.stringify(removed.result.content)).toBe(false);
    expect(removed.result.content[0].text).toContain("1 report task waiting for their confirmation was cancelled");
    await instance.waitForStatus("terminated");
    const t = await task(adminA, taskId);
    expect(t.status).toBe("cancelled");
    expect(t.statusMessage).toContain("was removed from the company while it waited for their confirmation");
  });

  it("removed outside the tools (straight from the membership table): the next tasks/get cancels it with a reason", async () => {
    await watch();
    const starter = await newInA("Task Removed In D1");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });
    await removeFromA(starter);
    const t = await task(adminA, taskId);
    expect(t.status).toBe("cancelled");
    expect(t.statusMessage).toContain("was removed from the company");
    await instance.waitForStatus("terminated");
    expect((await reportRow(adminA.orgId, runIdOf(taskId))).status).toBe("cancelled");
  });

  it("removed after answering but before the Workflow applies it: the run stops instead of reading", async () => {
    await watch();
    const starter = await newInA("Task Removed After Yes");
    const taskId = await startTask(starter, { year: 2026, months: 18 });
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "count orders" });
    // Hold the event, remove the starter, then deliver it.
    const realGet = env.SALES_REPORT.get.bind(env.SALES_REPORT);
    const held: Array<{ type: string; payload: unknown }> = [];
    vi.spyOn(env.SALES_REPORT, "get").mockImplementation(async (id: string) => {
      const real = await realGet(id);
      return { id: real.id, status: () => real.status(), sendEvent: async (e: { type: string; payload: unknown }) => void held.push(e) } as unknown as WorkflowInstance;
    });
    expect((await taskUpdate(starter, taskId, yes)).error).toBeUndefined();
    vi.restoreAllMocks();
    await removeFromA(starter);
    for (const e of held) await (await realGet(taskId)).sendEvent(e);
    await instance.waitForStatus("complete");
    const t = await task(adminA, taskId);
    expect(t.status).toBe("cancelled");
    expect(t.statusMessage).toContain("no longer a member");
  });
});

describe("status mapping", () => {
  it("maps a Workflow that errored after its retries to failed, with a plain reason and a JSON-RPC error", async () => {
    await watch(async (m) => m.mockStepError({ name: "compute totals" }, new Error("injected: always failing")));
    const starter = await newInA("Task Failure");
    const taskId = await startTask(starter);
    await (await onlyInstance()).waitForStatus("errored");
    const t = await task(starter, taskId);
    expect(t.status).toBe("failed");
    expect(t.error).toMatchObject({ code: -32603, message: expect.any(String) });
    expect(t.statusMessage).toMatch(/^Failed at "/);
    expect(t.statusMessage).not.toMatch(/injected|stack|SQL/i);
  });

  const base: ReportRun = {
    run_id: "ABCDEFGH23", requested_by: "u", year: 2026, status: "reading", current_step: null, summary: null, approved_by: null,
    created_at: "", updated_at: "", published_at: null, publish_refused_reason: null, failure_reason: null, months: 12, via_task: true,
    orders_counted: 10, pages_total: 1, pages_done: 0, confirm_key: null, confirm_message: null, confirmed_by: null, confirm_answer: null,
    cancelled_by: null, cancelled_reason: null,
  };
  const summary = { year: 2026, orders: 1, revenue: "1.00", products: 1, customers: 1, best_month: null, top_product: null, top_customer: null, computed_at: "" };
  const cases: Array<[string, Partial<ReportRun>, InstanceStatus["status"] | null, string]> = [
    ["queued", { status: "queued" }, "queued", "working"],
    ["reading", { status: "reading" }, "running", "working"],
    ["computing", { status: "computing" }, "running", "working"],
    ["saved", { status: "saved", summary }, "running", "working"],
    ["waiting to confirm", { status: "awaiting_confirmation", confirm_key: "confirm_size" }, "waiting", "input_required"],
    ["answered, not applied yet", { status: "awaiting_confirmation", confirm_key: "confirm_size", confirm_answer: "yes" }, "running", "working"],
    ["awaiting approval", { status: "awaiting_approval", summary }, "waiting", "completed"],
    ["published", { status: "published", summary }, null, "completed"],
    ["expired", { status: "expired", summary }, null, "completed"],
    ["refused at publish", { status: "refused", summary, publish_refused_reason: "demoted" }, null, "completed"],
    ["refused before saving", { status: "refused", publish_refused_reason: "removed" }, null, "cancelled"],
    ["failed (recorded)", { status: "failed", failure_reason: "x" }, null, "failed"],
    ["errored, not recorded", { status: "reading" }, "errored", "failed"],
    ["cancelled", { status: "cancelled", cancelled_reason: "x" }, null, "cancelled"],
    ["terminated by an operator", { status: "reading" }, "terminated", "cancelled"],
  ];
  for (const [label, row, instance, expected] of cases) {
    it(`maps ${label} to ${expected}`, () => {
      expect(mapState({ ...base, ...row }, instance ? ({ status: instance } as InstanceStatus) : null).state).toBe(expected);
    });
  }
});
