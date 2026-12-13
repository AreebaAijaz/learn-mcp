import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflowInstance } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { PLAN_CANCELLED_REASON, upgradeLink } from "../src/billing";
import { IMPORT_QUEUE } from "../src/import-consumer";
import type { ImportMessage } from "../src/imports";
import { monthOf } from "../src/usage";
import { meterOf, PLAN_UNITS, signedHeader } from "./helpers/billing";
import { callTool, callToolEliciting, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";

// STEP 20: billing that can't be tricked.
//
// Plans change ONLY through the Stripe webhook here, with events signed the
// way Stripe signs them (HMAC-SHA256 over the raw body with the test webhook
// secret from vitest.config.ts). Checkout sessions are made up by
// src/stripe.ts (STRIPE_TRANSPORT=test), so nothing reaches Stripe, but they
// are created and recorded through the real upgrade_plan tool. Usage is
// counted by the real UsageMeter Durable Object of each company.

vi.setConfig({ testTimeout: 240_000 });

const ORIGIN = "http://localhost:8787";

let ownerA: Connection; // owner (admin) of company A
let memberA: Connection; // plain member of company A
let ownerB: Connection; // owner of company B

beforeAll(async () => {
  [ownerA, ownerB] = await Promise.all([connectNewUser("Billing A Owner"), connectNewUser("Billing B Owner")]);
  memberA = await connectNewUser("Billing A Member", { joinOrgId: ownerA.orgId, role: "member" });
});
afterEach(() => vi.restoreAllMocks());

// `any`: raw JSON results off the wire; the tests check their shape.
async function ok(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, message.result.content?.[0]?.text).toBe(false);
  return message.result;
}

/** The company's plan row as the owner sees it (with the company set), or null for "never paid". */
const planRow = (orgId: string) =>
  asOwnerFor(orgId, async (q) => (await q("SELECT plan_id, status, last_event_created, updated_at, downgraded_at FROM company_plans WHERE org_id = $1", [orgId]))[0] ?? null);

const sessionsOf = (orgId: string) => asOwnerFor(orgId, (q) => q("SELECT session_id, plan_id, requested_by FROM checkout_sessions WHERE org_id = $1", [orgId]));

/** An owner starts a checkout through the real tool (no elicitation): the made-up session's ID. */
async function checkoutFor(owner: Connection, plan: "pro" | "team" = "pro"): Promise<string> {
  const result = await ok(owner, "upgrade_plan", { plan });
  expect(result.structuredContent.status).toBe("checkout_link");
  return new URL(result.structuredContent.checkout_url).pathname.split("/").pop()!;
}

// --- Stripe events, built and signed as Stripe would ------------------------------------

let eventNumber = 0;
const eventId = () => `evt_test${Date.now()}x${eventNumber++}`;
const subscriptionIdNew = () => `sub_T${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
const now = () => Math.floor(Date.now() / 1000);

function completedEvent(sessionId: string, created: number, extra: Record<string, unknown> = {}, subscription = subscriptionIdNew()) {
  return {
    id: eventId(),
    object: "event",
    type: "checkout.session.completed",
    created,
    livemode: false,
    data: { object: { id: sessionId, object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", subscription, customer: "cus_TestCustomer1", ...extra } },
  };
}

function subscriptionEvent(type: "customer.subscription.updated" | "customer.subscription.deleted", subscriptionId: string, created: number, status: string, price = "price_testpro") {
  return {
    id: eventId(),
    object: "event",
    type,
    created,
    livemode: false,
    data: { object: { id: subscriptionId, object: "subscription", status, customer: "cus_TestCustomer1", items: { data: [{ price: { id: price } }] } } },
  };
}

/** POSTs an event to the Worker's webhook, signed (or with the header given). */
async function deliver(event: unknown, header?: string): Promise<{ status: number; body: any }> {
  const payload = JSON.stringify(event);
  const response = await exports.default.fetch(`${ORIGIN}/stripe/webhook`, {
    method: "POST",
    headers: { host: "localhost:8787", "content-type": "application/json", "stripe-signature": header ?? (await signedHeader(payload)) },
    body: payload,
  });
  return { status: response.status, body: await response.json() };
}

/** Makes `owner`'s company Pro the real way: a checkout, then Stripe's signed completion. Returns the subscription ID. */
async function upgradeToPro(owner: Connection, created = now()): Promise<string> {
  const session = await checkoutFor(owner);
  const subscription = subscriptionIdNew();
  expect((await deliver(completedEvent(session, created, {}, subscription))).body.outcome).toBe("applied");
  return subscription;
}

// =========================================================================================

describe("who may upgrade", () => {
  it("refuses a member who isn't an owner or admin, through the tool and through an upgrade link", async () => {
    const before = (await sessionsOf(ownerA.orgId)).length;
    expect(errorText(await callTool(memberA, "upgrade_plan", { plan: "pro" }))).toMatch(/Only a company owner or admin/);
    // Even a correctly sealed link made for the member is refused when opened: the role is read NOW.
    const link = await upgradeLink(memberA, "pro");
    const opened = await exports.default.fetch(link, { headers: { host: "localhost:8787" }, redirect: "manual" });
    expect(opened.status).toBe(403);
    // No Checkout session was created for company A by either attempt.
    expect((await sessionsOf(ownerA.orgId)).length).toBe(before);
  });

  it("lets the owner start a checkout: recorded against the company, then a URL elicitation or a plain link, never a form", async () => {
    // A client that can open URLs: input_required with a URL-mode elicitation to Stripe.
    const asked = (await rpc(ownerA, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } }, "upgrade_plan", { elicitation: { url: {} } })).result;
    expect(asked.resultType).toBe("input_required");
    const request = asked.inputRequests.checkout;
    expect(request.params.mode).toBe("url");
    expect(request.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(request.params).not.toHaveProperty("requestedSchema"); // no form, so no card fields
    // The session it opens was recorded against company A, by the owner, for Pro.
    const sessionId = new URL(request.params.url).pathname.split("/").pop();
    expect(await sessionsOf(ownerA.orgId)).toContainEqual({ session_id: sessionId, plan_id: "pro", requested_by: ownerA.userId });
    // The retry after the user opened it says the plan changes only when Stripe confirms.
    const back = (await rpc(ownerA, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" }, requestState: asked.requestState, inputResponses: { checkout: { action: "accept" } } }, "upgrade_plan", { elicitation: { url: {} } })).result;
    expect(back.structuredContent.status).toBe("checkout_opened");
    expect(back.content[0].text).toMatch(/only|as soon as Stripe confirms/);
    expect((await planRow(ownerA.orgId))?.plan_id ?? "free").toBe("free");
    // A client without URL elicitation: the plain link fallback.
    expect(await checkoutFor(ownerA)).toMatch(/^cs_test_/);
  });
});

describe("the Stripe webhook", () => {
  it("refuses an unsigned, a wrongly signed and a stale event, and changes nothing", async () => {
    const event = completedEvent("cs_test_whatever", now());
    expect((await deliver(event, "t=1,v1=" + "0".repeat(64))).status).toBe(400);
    expect((await deliver(event, await signedHeader(JSON.stringify(event), now(), "whsec_someone_elses_secret_000000000"))).status).toBe(400);
    expect((await deliver(event, await signedHeader(JSON.stringify(event), now() - 3600))).status).toBe(400);
    // Signed over different bytes than the body sent: refused.
    const header = await signedHeader(JSON.stringify(event));
    const tampered = await exports.default.fetch(`${ORIGIN}/stripe/webhook`, {
      method: "POST",
      headers: { host: "localhost:8787", "stripe-signature": header },
      body: JSON.stringify({ ...event, type: "customer.subscription.deleted" }),
    });
    expect(tampered.status).toBe(400);
  });

  it("finds the company from OUR session record: an event for A's session can't change B, even when its metadata names B", async () => {
    const sessionA = await checkoutFor(ownerA);
    const event = completedEvent(sessionA, now(), {
      // Everything an attacker might plant to point the payment at B.
      metadata: { org_id: ownerB.orgId, orgId: ownerB.orgId, company: ownerB.orgId },
      client_reference_id: ownerB.orgId,
    });
    expect((await deliver(event)).body.outcome).toBe("applied");
    expect((await planRow(ownerA.orgId))?.plan_id).toBe("pro");
    expect(await planRow(ownerB.orgId)).toBeNull();
    // B's own view says free; A's says Pro, with the Pro limit pushed to A's meter.
    expect((await ok(ownerB, "get_my_plan")).structuredContent).toMatchObject({ plan: "free", monthly_units: PLAN_UNITS.free });
    expect((await ok(ownerA, "get_my_plan")).structuredContent).toMatchObject({ plan: "pro", monthly_units: PLAN_UNITS.pro });
    // A session this server never created (say, made in the dashboard with B in its metadata): ignored.
    const stray = completedEvent("cs_test_never_created_here", now(), { metadata: { org_id: ownerB.orgId } });
    expect((await deliver(stray)).body.outcome).toBe("unknown_session");
    expect(await planRow(ownerB.orgId)).toBeNull();
  });

  it("applies the same event once, even when two deliveries race", async () => {
    const owner = await connectNewUser("Billing Duplicate Owner");
    const session = await checkoutFor(owner);
    const event = completedEvent(session, now());
    const [first, second] = await Promise.all([deliver(event), deliver(event)]);
    expect([first.body.outcome, second.body.outcome].sort()).toEqual(["applied", "duplicate"]);
    const after = await planRow(owner.orgId);
    expect(after.plan_id).toBe("pro");
    // A third delivery later: still nothing changes.
    expect((await deliver(event)).body.outcome).toBe("duplicate");
    expect((await planRow(owner.orgId)).updated_at).toEqual(after.updated_at);
    const recorded = await asOwnerFor(owner.orgId, (q) => q("SELECT outcome FROM stripe_events WHERE event_id = $1", [event.id]));
    expect(recorded).toEqual([{ outcome: "applied" }]);
  });

  it("ignores an older event that arrives after a newer one", async () => {
    const owner = await connectNewUser("Billing Order Owner");
    const t = now();
    const subscription = await upgradeToPro(owner, t);
    // Newer: the subscription is cancelled. Applied: back to free.
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", subscription, t + 100, "canceled"))).body.outcome).toBe("applied");
    expect((await planRow(owner.orgId)).plan_id).toBe("free");
    // Older (sent earlier, delivered late): "still active on Pro". It must not undo the cancellation.
    expect((await deliver(subscriptionEvent("customer.subscription.updated", subscription, t + 50, "active"))).body.outcome).toBe("older_than_applied");
    const row = await planRow(owner.orgId);
    expect(row).toMatchObject({ plan_id: "free", status: "canceled" });
    expect(Number(row.last_event_created)).toBe(t + 100);
  });
});

describe("the plan check on every call", () => {
  it("lets twenty calls at once take only the units that are left, and refuses the rest with a recoverable message", async () => {
    const owner = await connectNewUser("Billing Limit Owner");
    const member = await connectNewUser("Billing Limit Member", { joinOrgId: owner.orgId, role: "member" });
    const other = await connectNewUser("Billing Limit Other Company");
    // Use up all but five of the free plan's units this month.
    await meterOf(owner.orgId).take(owner.orgId, { units: PLAN_UNITS.free - 5, month: monthOf(), plan: { planId: "free", monthlyUnits: PLAN_UNITS.free } });

    const calls = await Promise.all(Array.from({ length: 20 }, () => callTool(owner, "list_event_subscriptions")));
    const passed = calls.filter((m) => !m.error && !m.result.isError);
    const refused = calls.filter((m) => m.result?.isError);
    expect(passed).toHaveLength(5);
    expect(refused).toHaveLength(15);
    expect((await meterOf(owner.orgId).peek(owner.orgId, monthOf())).used).toBe(PLAN_UNITS.free);

    // The owner's message: what happened, when it resets, and an upgrade link that opens OUTSIDE the chat.
    const text = errorText(refused[0]);
    expect(text).toMatch(/Monthly usage limit reached/);
    expect(text).toMatch(/resets on \d{4}-\d{2}-01/);
    expect(text).toMatch(new RegExp(`${ORIGIN}/billing/upgrade\\?plan=pro&`));
    expect(text).toMatch(/outside the chat/);
    // The link really leads to Stripe Checkout for this company.
    const link = /(http:\/\/localhost:8787\/billing\/upgrade\?\S+)/.exec(text)![1]!;
    const opened = await exports.default.fetch(link, { headers: { host: "localhost:8787" }, redirect: "manual" });
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    // A member is told who can upgrade, and gets no link.
    const memberText = errorText(await callTool(member, "list_event_subscriptions"));
    expect(memberText).toMatch(/Only a company owner or admin/);
    expect(memberText).not.toMatch(/billing\/upgrade/);

    // get_my_plan still works at the limit, and counts nothing.
    expect((await ok(owner, "get_my_plan")).structuredContent).toMatchObject({ used: PLAN_UNITS.free, remaining: 0 });
    // Tenant isolation: another company's usage is its own.
    await ok(other, "list_event_subscriptions");
    expect((await meterOf(other.orgId).peek(other.orgId, monthOf())).used).toBe(1);
  });

  it("confirms a year-long report's cost on the free plan, stating the share of the limit, before taking any units", async () => {
    const owner = await connectNewUser("Billing Report Owner");
    await seedCompany(owner.orgId);
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({ id: "x" } as never);
    const usedBefore = (await meterOf(owner.orgId).peek(owner.orgId, monthOf())).used;

    // With forms: a form elicitation that states the cost; a yes/no field and nothing else.
    const asked = (await callToolEliciting(owner, "start_sales_report", { year: 2026 })).result;
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.confirm.params.message).toMatch(/12 of your company's 500 monthly usage units \(2\.4% of the Free plan's limit\)/);
    expect(Object.keys(asked.inputRequests.confirm.params.requestedSchema.properties)).toEqual(["confirm"]);

    // Without forms: the two-call fallback. Nothing started, no units taken yet.
    const first = (await callTool(owner, "start_sales_report", { year: 2026 })).result;
    expect(first.structuredContent.status).toBe("confirmation_needed");
    expect(create).not.toHaveBeenCalled();
    expect((await meterOf(owner.orgId).peek(owner.orgId, monthOf())).used).toBe(usedBefore);
    // The second call with the code: started, and exactly 12 units taken.
    const started = await ok(owner, "start_sales_report", { year: 2026, confirmation_code: first.structuredContent.confirmation_code });
    expect(started.structuredContent.status).toBe("started");
    expect(create).toHaveBeenCalledTimes(1);
    expect((await meterOf(owner.orgId).peek(owner.orgId, monthOf())).used).toBe(usedBefore + 12);
  });
});

describe("a cancellation stops queued work", () => {
  it("stops a queued import at its next run-time check", async () => {
    const owner = await connectNewUser("Billing Import Owner");
    await seedCompany(owner.orgId);
    const subscription = await upgradeToPro(owner);
    const sent: ImportMessage[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body as ImportMessage);
      return undefined as never;
    });
    const csv = ["customer,order_date,product,quantity", "Rawal Retail,2026-03-01,Sugar 1kg,1", "Rawal Retail,2026-03-02,Sugar 1kg,2"].join("\n");
    const importId = (await ok(owner, "bulk_import_orders", { csv })).structuredContent.import_id;
    expect(sent.length).toBeGreaterThan(0);

    // The subscription is cancelled while the import waits on the queue.
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", subscription, now() + 1, "canceled"))).body.outcome).toBe("applied");

    // The queue now delivers the messages: the consumer stops, nothing is imported.
    const batch = createMessageBatch(IMPORT_QUEUE, sent.map((body, i) => ({ id: `bill-${i}`, timestamp: new Date(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await worker.queue(batch);
    expect((await getQueueResult(batch, ctx)).retryMessages).toEqual([]);
    const status = (await ok(owner, "get_import_status", { import_id: importId })).structuredContent.imports[0];
    expect(status).toMatchObject({ status: "refused", rows_imported: 0 });
    expect(status.refused_reason).toBe(PLAN_CANCELLED_REASON);
    const orders = await asOwnerFor(owner.orgId, (q) => q("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND import_id = $2::uuid", [owner.orgId, importId]));
    expect(orders[0].n).toBe(0);
  });

  it("stops a queued report at its next run-time check instead of finishing it", async () => {
    const owner = await connectNewUser("Billing Report Cancel Owner");
    await seedCompany(owner.orgId);
    const subscription = await upgradeToPro(owner);
    // Hold the Workflow start, so the run is queued but no step has run yet.
    let held: { id: string; params: unknown } | undefined;
    const create = vi.spyOn(env.SALES_REPORT, "create").mockImplementation(async (options) => {
      held = options as { id: string; params: unknown };
      return { id: held.id } as never;
    });
    const runId = (await ok(owner, "start_sales_report", { year: 2026 })).structuredContent.run_id;
    expect(held).toBeDefined();
    create.mockRestore();

    expect((await deliver(subscriptionEvent("customer.subscription.deleted", subscription, now() + 1, "canceled"))).body.outcome).toBe("applied");

    // Now the instance really starts, after the cancellation.
    const instance = await introspectWorkflowInstance(env.SALES_REPORT, held!.id);
    try {
      await env.SALES_REPORT.create(held as never);
      await instance.waitForStatus("complete");
    } finally {
      await instance.dispose();
    }
    const [run] = await asOwnerFor(owner.orgId, (q) => q("SELECT status, cancelled_by, cancelled_reason, summary FROM reports WHERE org_id = $1 AND run_id = $2", [owner.orgId, runId]));
    expect(run).toMatchObject({ status: "cancelled", cancelled_by: "service:billing", cancelled_reason: PLAN_CANCELLED_REASON, summary: null });
  });
});
