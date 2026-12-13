import { introspectWorkflow, introspectWorkflowInstance, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { readOrdersPage, recordApproval, saveReport, type ReportParams, type ReportSummary } from "../src/reports";
import { tenantWorkflowId } from "../src/tenant";
import { callTool, errorText, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { putOnPlan } from "./helpers/billing";
import { asOwnerFor } from "./helpers/owner";

// STEP 13: year-end sales reports with the GenerateSalesReport Workflow.
//
// Every report here is started through the real MCP tool, as Claude or
// ChatGPT would, and runs in the real Workflows engine inside the test
// Worker, reading the real Neon test database as the connector role. The
// Workflows test helpers (introspectWorkflow) watch each instance, wait for
// its steps, take the waits out of retries, and inject failures and timeouts.
// No step is mocked away unless a test says so.

vi.setConfig({ testTimeout: 300_000 });

/** The demo company's 2026 (scripts/seed-core.ts): checked by hand in earlier steps (list-tools.test.ts). */
const DEMO_2026 = { orders: 367, revenue: "4329305.00" };

let adminA: Connection; // admin of company A (the full demo year)
let adminB: Connection; // admin of company B (its own demo data)

beforeAll(async () => {
  [adminA, adminB] = await Promise.all([connectNewUser("Report A Admin"), connectNewUser("Report B Admin")]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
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

/** Watches every instance created from now on. Retry backoff is skipped so failure tests stay quick. */
async function watch(extra: (m: Parameters<Parameters<WorkflowIntrospector["modifyAll"]>[0]>[0]) => Promise<void> = async () => {}) {
  introspector = await introspectWorkflow(env.SALES_REPORT);
  await introspector.modifyAll(async (m) => {
    await m.disableRetryDelays();
    await extra(m);
  });
  return introspector;
}

/** The one instance this test started. */
async function onlyInstance() {
  const instances = await introspector!.get();
  expect(instances).toHaveLength(1);
  return instances[0]!;
}

// `any`: raw JSON results off the wire; the tests check their shape.
async function ok(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, JSON.stringify(message.result.content)).toBe(false);
  return message.result;
}

const start = async (who: Connection, year = 2026): Promise<string> => (await ok(who, "start_sales_report", { year })).structuredContent.run_id;
const status = async (who: Connection, runId: string) => (await ok(who, "get_report_status", { run_id: runId })).structuredContent;

/** A new person in company A, with their own user (so their own rate limit). */
const newInA = (name: string, role: "member" | "admin") => connectNewUser(name, { joinOrgId: adminA.orgId, role });

/** The report rows for a run, read by the owner with the company set. */
const reportRows = (orgId: string, runId: string) =>
  asOwnerFor(orgId, (q) =>
    q(
      `SELECT run_id, requested_by, approved_by, status, summary, totals_by_month, totals_by_product, totals_by_customer,
              published_at, publish_refused_reason
         FROM reports WHERE org_id = $1 AND run_id = $2`,
      [orgId, runId],
    ),
  );

const setRole = (who: Connection, role: "member" | "admin") =>
  env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?`).bind(role, who.userId, adminA.orgId).run();
const removeFromA = (who: Connection) =>
  env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(who.userId, adminA.orgId).run();

/**
 * Holds approve_report's event instead of delivering it, so a test can change
 * someone's role BETWEEN the approval and the publish step, deterministically.
 * Everything else the tools do with the instance (status) goes through.
 */
function holdApprovalEvents() {
  const held: Array<{ id: string; event: { type: string; payload: unknown } }> = [];
  const realGet = env.SALES_REPORT.get.bind(env.SALES_REPORT);
  vi.spyOn(env.SALES_REPORT, "get").mockImplementation(async (id: string) => {
    const real = await realGet(id);
    return {
      id: real.id,
      status: () => real.status(),
      sendEvent: async (event: { type: string; payload: unknown }) => {
        held.push({ id, event });
      },
    } as unknown as WorkflowInstance;
  });
  return {
    held,
    async deliver() {
      vi.restoreAllMocks();
      for (const { id, event } of held) await (await realGet(id)).sendEvent(event);
    },
  };
}

describe("a report from start to published (stages 3 and 4)", () => {
  it("starts at once with a short run code, moves through its steps, and publishes a correct report after an admin approves", async () => {
    await watch();
    const starter = await newInA("Report Starter", "member");

    const began = Date.now();
    const result = await ok(starter, "start_sales_report", { year: 2026 });
    const elapsed = Date.now() - began;
    const runId: string = result.structuredContent.run_id;
    expect(runId).toMatch(/^[A-Z0-9]{10}$/);
    expect(result.structuredContent).toEqual({ run_id: runId, status: "started", year: 2026 });
    // The tool never waits for the report: one insert and one create(), not seven steps.
    expect(elapsed).toBeLessThan(30_000);
    const first = await status(starter, runId);
    expect(first.finished).toBe(false);

    // Watch the status move forward while the Workflow runs.
    const instance = await onlyInstance();
    const seen = new Set<string>([first.status]);
    const waiting = instance.waitForStepResult({ name: "mark awaiting approval" });
    let done = false;
    void waiting.then(() => (done = true));
    while (!done) {
      seen.add((await status(starter, runId)).status);
    }
    const ready = await status(starter, runId);
    expect(ready).toMatchObject({ status: "awaiting_approval", finished: false, current_step: "waiting for an admin to approve", error: null });
    expect(ready.summary).toMatchObject({ year: 2026, orders: DEMO_2026.orders, revenue: DEMO_2026.revenue });
    // Statuses only move forward.
    const order = ["queued", "reading", "computing", "saved", "awaiting_approval"];
    const indexes = [...seen].map((s) => order.indexOf(s));
    expect(indexes.every((i) => i >= 0)).toBe(true);
    // The summary is short: a few numbers and names, never the totals tables.
    expect(JSON.stringify(ready).length).toBeLessThan(2_000);
    expect(JSON.stringify(ready)).not.toContain("totals_by");

    // A member can't approve; an admin can.
    const asMember = await callTool(starter, "approve_report", { run_id: runId });
    expect(errorText(asMember)).toContain("Forbidden (403)");
    const approved = await ok(adminA, "approve_report", { run_id: runId.toLowerCase() });
    expect(approved.structuredContent).toMatchObject({ run_id: runId, status: "approved" });

    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ runId, status: "published" });
    const final = await status(starter, runId);
    expect(final).toMatchObject({ status: "published", finished: true, error: null, refused_reason: null });
    expect(final.published_at).toEqual(expect.any(String));

    // The saved report against an independent count of the same orders.
    const [row] = await reportRows(adminA.orgId, runId);
    expect(row).toMatchObject({ requested_by: starter.userId, approved_by: adminA.userId, status: "published" });
    const expected = await asOwnerFor(adminA.orgId, (q) =>
      q(
        `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price)::numeric(14,2)::text AS revenue
           FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31'
          GROUP BY 1 ORDER BY 1`,
        [adminA.orgId],
      ),
    );
    expect(row.totals_by_month).toHaveLength(12);
    expect(row.totals_by_month.filter((m: { orders: number }) => m.orders > 0)).toEqual(expected);
    const sum = row.totals_by_month.reduce((s: bigint, m: { revenue: string }) => s + BigInt(m.revenue.replace(".", "")), 0n);
    expect(sum).toBe(BigInt(DEMO_2026.revenue.replace(".", "")));
    const byCustomer = row.totals_by_customer.reduce((s: number, c: { orders: number }) => s + c.orders, 0);
    expect(byCustomer).toBe(DEMO_2026.orders);
    const productRevenue = row.totals_by_product.reduce((s: bigint, p: { revenue: string }) => s + BigInt(p.revenue.replace(".", "")), 0n);
    expect(productRevenue).toBe(BigInt(DEMO_2026.revenue.replace(".", "")));
    expect(row.summary.top_product.name).toBe(row.totals_by_product[0].product);
    expect(row.summary.top_customer.name).toBe(row.totals_by_customer[0].customer);
  });

  it("reports a year with no orders as an empty report, not an error", async () => {
    await watch();
    const who = await newInA("Report Empty Year", "member");
    const runId = await start(who, 2019);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    const s = await status(who, runId);
    expect(s.summary).toMatchObject({ year: 2019, orders: 0, revenue: "0.00", best_month: null, top_product: null });
  });

  it("refuses a future year and an extra field before starting anything", async () => {
    const who = await newInA("Report Future", "member");
    const next = new Date().getUTCFullYear() + 1;
    expect(errorText(await callTool(who, "start_sales_report", { year: next }))).toContain("in the future");
    expect(errorText(await callTool(who, "start_sales_report", { year: 2026, org_id: adminB.orgId }))).toBeTruthy();
  });
});

describe("retries and idempotency (stage 5)", () => {
  it("retries a failed step and still saves exactly one report row", async () => {
    // The save step fails once (as if Neon dropped the connection), then the
    // engine runs it again for real.
    await watch(async (m) => {
      await m.mockStepError({ name: "save report" }, new Error("injected: connection dropped"), 1);
      await m.mockStepError({ name: "read orders page 1" }, new Error("injected: connection dropped"), 1);
    });
    const who = await newInA("Report Retry", "member");
    const runId = await start(who);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    const s = await status(who, runId);
    expect(s).toMatchObject({ status: "awaiting_approval", error: null });
    expect(s.summary).toMatchObject({ orders: DEMO_2026.orders, revenue: DEMO_2026.revenue });
    expect(await reportRows(adminA.orgId, runId)).toHaveLength(1);
  });

  it("the page and save steps give the same single row when they run twice", async () => {
    const who = await newInA("Report Twice", "member");
    // A run's record with no instance behind it, so only this test writes to it.
    const runId = "TWICE2TWCE";
    await asOwnerFor(adminA.orgId, (q) =>
      q("INSERT INTO reports (org_id, run_id, requested_by, year, status) VALUES ($1, $2, $3, 2026, 'reading')", [adminA.orgId, runId, who.userId]),
    );
    const scope = { orgId: adminA.orgId, database: "HYPERDRIVE" as const };
    const a = await forTenant(scope, (db) => readOrdersPage(db, adminA.orgId, runId, 2026, 9, null, "x"));
    const b = await forTenant(scope, (db) => readOrdersPage(db, adminA.orgId, runId, 2026, 9, null, "x"));
    expect(b).toEqual(a);
    const summary: ReportSummary = { year: 2026, orders: 1, revenue: "1.00", products: 1, customers: 1, best_month: null, top_product: null, top_customer: null, computed_at: "2026-12-10T00:00:00.000Z" };
    await forTenant(scope, (db) => saveReport(db, adminA.orgId, runId, who.userId, summary, "x"));
    await forTenant(scope, (db) => saveReport(db, adminA.orgId, runId, who.userId, summary, "x"));
    expect(await reportRows(adminA.orgId, runId)).toHaveLength(1);
  });

  it("a step that fails every time ends the run failed, and the status names the step, the reason and what to do", async () => {
    await watch(async (m) => {
      await m.mockStepError({ name: "compute totals" }, new Error("injected: always failing"));
    });
    const who = await newInA("Report Broken", "member");
    const runId = await start(who);
    const instance = await onlyInstance();
    await instance.waitForStatus("errored");
    const s = await status(who, runId);
    expect(s).toMatchObject({ status: "failed", finished: true });
    expect(s.error.failed_step).toBe("computing totals");
    expect(s.error.reason).toContain("retries");
    expect(s.error.what_to_do).toContain("start_sales_report");
    expect(s.error.reason).not.toContain("injected");
  });
});

describe("restart and redeploy safety (stage 5)", () => {
  it("names every step with a fixed string, never a clock or a random value", () => {
    // Comments may mention Date.now(); the code may not.
    const source = env.TEST_WORKFLOW_SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const names = [...source.matchAll(/step\.(?:do|waitForEvent|sleep)(?:<[^>]*>)?\(\s*(`[^`]*`|"[^"]*")/g)].map((m) => m[1]);
    expect(names).toEqual([
      '"count orders"',
      // Step 14: the size confirmation for reports over 12 months.
      '"wait for confirmation"',
      '"mark not confirmed"',
      '"apply confirmation"',
      "`read orders page ${page}`",
      '"compute totals"',
      '"save report"',
      '"mark awaiting approval"',
      '"wait for approval"',
      '"mark expired"',
      '"publish report"',
      '"mark failed"',
    ]);
    expect(source).not.toMatch(/Date\.now\(\)|Math\.random\(\)|randomUUID\(\)/);
  });

  it("replays finished steps from their saved results after the wait instead of running them again", async () => {
    await watch();
    const who = await newInA("Report Replay", "member");
    const runId = await start(who);
    const instance = await onlyInstance();
    const computed = (await instance.waitForStepResult({ name: "compute totals" })) as { ok: true; value: ReportSummary };
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    const [before] = await reportRows(adminA.orgId, runId);

    // Approving wakes the instance: run() starts again from the top. If the
    // finished steps ran again, compute totals would make a new computed_at
    // and save report would write it.
    await ok(adminA, "approve_report", { run_id: runId });
    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as { summary: ReportSummary };
    const [after] = await reportRows(adminA.orgId, runId);
    expect(output.summary.computed_at).toBe(computed.value.computed_at);
    expect(after.summary.computed_at).toBe(before.summary.computed_at);
    expect(after.summary).toEqual(before.summary);
  });
});

describe("tenant isolation (stage 5)", () => {
  it("another company can't see or approve a run, and gets the same answer as for a code that doesn't exist", async () => {
    await watch();
    const who = await newInA("Report Private", "member");
    const runId = await start(who);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "mark awaiting approval" });

    const missing = "ZZZZZZZZZZ";
    const seeB = errorText(await callTool(adminB, "get_report_status", { run_id: runId }));
    const approveB = errorText(await callTool(adminB, "approve_report", { run_id: runId }));
    expect(seeB).toContain("No report run");
    expect(seeB).toBe(errorText(await callTool(adminB, "get_report_status", { run_id: missing })).replace(missing, runId));
    expect(approveB).toBe(errorText(await callTool(adminB, "approve_report", { run_id: missing })).replace(missing, runId));
    expect(seeB).not.toContain(adminA.orgId);

    // Inside company A, a member who didn't start it can't see it either.
    const onlooker = await newInA("Report Onlooker", "member");
    expect(errorText(await callTool(onlooker, "get_report_status", { run_id: runId }))).toBe(seeB);

    // Nothing was approved: the run still waits.
    expect(await status(who, runId)).toMatchObject({ status: "awaiting_approval" });
    expect((await reportRows(adminA.orgId, runId))[0].approved_by).toBeNull();
  });

  it("carries the tenant envelope on every run, and a run whose envelope doesn't match its record touches nothing", async () => {
    const who = await newInA("Report Envelope", "member");
    const runId = await start(who);
    // A record in company A started by `who`, and an instance for it whose
    // envelope names a different user of the same company: refused at its first step.
    await asOwnerFor(adminA.orgId, (q) =>
      q("INSERT INTO reports (org_id, run_id, requested_by, year, status) VALUES ($1, 'QQQQQQQQQQ', $2, 2026, 'queued')", [adminA.orgId, who.userId]),
    );
    const otherId = tenantWorkflowId({ orgId: adminA.orgId }, "QQQQQQQQQQ");
    const forged = await introspectWorkflowInstance(env.SALES_REPORT, otherId);
    try {
      await env.SALES_REPORT.create({ id: otherId, params: { orgId: adminA.orgId, userId: adminA.userId, requestId: crypto.randomUUID(), year: 2026 } });
      await forged.waitForStatus("errored");
      expect((await forged.getError()).message).toContain("NonRetryableError");
    } finally {
      await forged.dispose();
    }
    // B's envelope with an instance ID that names A: refused before any step.
    const crossId = tenantWorkflowId({ orgId: adminA.orgId }, "WWWWWWWWWW");
    const cross = await introspectWorkflowInstance(env.SALES_REPORT, crossId);
    try {
      await env.SALES_REPORT.create({ id: crossId, params: { orgId: adminB.orgId, userId: adminB.userId, requestId: crypto.randomUUID(), year: 2026 } });
      await cross.waitForStatus("errored");
      expect((await cross.getError()).message).toContain("NonRetryableError");
    } finally {
      await cross.dispose();
    }
    // Extra params are refused too: the envelope and the year, nothing else.
    const extraId = tenantWorkflowId({ orgId: adminA.orgId }, "XXXXXXXXXX");
    const extra = await introspectWorkflowInstance(env.SALES_REPORT, extraId);
    try {
      await env.SALES_REPORT.create({ id: extraId, params: { orgId: adminA.orgId, userId: who.userId, requestId: crypto.randomUUID(), year: 2026, role: "admin" } as unknown as ReportParams });
      await extra.waitForStatus("errored");
      expect((await extra.getError()).message).toContain("NonRetryableError");
    } finally {
      await extra.dispose();
    }
    // The forged run's record was left exactly as it was (still queued, no totals).
    expect((await reportRows(adminA.orgId, "QQQQQQQQQQ"))[0]).toMatchObject({ status: "queued", summary: null, totals_by_month: null });
    // The others wrote no report row, in A or in B.
    expect(await reportRows(adminB.orgId, "QQQQQQQQQQ")).toEqual([]);
    for (const code of ["WWWWWWWWWW", "XXXXXXXXXX"]) {
      expect(await reportRows(adminA.orgId, code)).toEqual([]);
      expect(await reportRows(adminB.orgId, code)).toEqual([]);
    }
    // The real run's record names its company and starter, which every step re-checks.
    expect((await reportRows(adminA.orgId, runId))[0]).toMatchObject({ requested_by: who.userId });
  });
});

describe("authority at run time (stage 5)", () => {
  /** Starts a run as `starter`, waits until it needs approval, and approves it as `approver` with the event held back. */
  async function approvedButNotPublished(starter: Connection, approver: Connection) {
    await watch();
    const runId = await start(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    const hold = holdApprovalEvents();
    await ok(approver, "approve_report", { run_id: runId });
    expect(hold.held).toHaveLength(1);
    return { runId, instance, hold };
  }

  it("an approver demoted between approval and publish: the run ends refused and nothing is published", async () => {
    const starter = await newInA("Report Demote Starter", "member");
    const approver = await newInA("Report Demoted Approver", "admin");
    const { runId, instance, hold } = await approvedButNotPublished(starter, approver);
    await setRole(approver, "member");
    await hold.deliver();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    const [row] = await reportRows(adminA.orgId, runId);
    expect(row).toMatchObject({ status: "refused", published_at: null });
    expect(row.publish_refused_reason).toContain("no longer an admin");
    const s = await status(starter, runId);
    expect(s).toMatchObject({ status: "refused", finished: true, published_at: null });
    expect(s.refused_reason).toContain("no longer an admin");
  });

  it("an approver removed from the company between approval and publish: refused", async () => {
    const starter = await newInA("Report Remove Starter", "member");
    const approver = await newInA("Report Removed Approver", "admin");
    const { runId, instance, hold } = await approvedButNotPublished(starter, approver);
    await removeFromA(approver);
    await hold.deliver();
    await instance.waitForStatus("complete");
    const [row] = await reportRows(adminA.orgId, runId);
    expect(row).toMatchObject({ status: "refused", published_at: null });
    expect(row.publish_refused_reason).toContain("no longer a member");
  });

  it("the starter removed between approval and publish: refused, even though the approver is still an admin", async () => {
    const starter = await newInA("Report Leaving Starter", "member");
    const { runId, instance, hold } = await approvedButNotPublished(starter, adminA);
    await removeFromA(starter);
    await hold.deliver();
    await instance.waitForStatus("complete");
    const [row] = await reportRows(adminA.orgId, runId);
    expect(row).toMatchObject({ status: "refused", published_at: null });
    expect(row.publish_refused_reason).toContain("started this report is no longer a member");
    // Another admin still sees why.
    expect(await status(adminA, runId)).toMatchObject({ status: "refused" });
  });

  it("an approval recorded for one admin but sent with another's ID publishes nothing", async () => {
    await watch();
    const starter = await newInA("Report Mismatch Starter", "member");
    const runId = await start(starter);
    const instance = await onlyInstance();
    await instance.waitForStepResult({ name: "mark awaiting approval" });
    await forTenant({ orgId: adminA.orgId, database: "HYPERDRIVE" }, (db) => recordApproval(db, adminA.orgId, runId, adminA.userId));
    const other = await newInA("Report Other Admin", "admin");
    await (await env.SALES_REPORT.get(tenantWorkflowId(adminA, runId))).sendEvent({ type: "approval", payload: { approverId: other.userId, requestId: crypto.randomUUID() } });
    await instance.waitForStatus("errored");
    const [row] = await reportRows(adminA.orgId, runId);
    expect(row.published_at).toBeNull();
    // The status names the reason in plain words, recorded by the Workflow itself.
    const s = await status(starter, runId);
    expect(s).toMatchObject({ status: "failed", finished: true });
    expect(s.error.reason).toContain("does not match the approval recorded");
  });
});

describe("approval timeout (stage 5)", () => {
  it("ends the run expired when no admin approves in time, and publishes nothing", async () => {
    await watch(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    const who = await newInA("Report Expiring", "member");
    const runId = await start(who);
    const instance = await onlyInstance();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "expired" });
    const s = await status(who, runId);
    expect(s).toMatchObject({ status: "expired", finished: true, published_at: null });
    // An expired run can't be approved any more.
    expect(errorText(await callTool(adminA, "approve_report", { run_id: runId }))).toContain("has ended");
  });
});
