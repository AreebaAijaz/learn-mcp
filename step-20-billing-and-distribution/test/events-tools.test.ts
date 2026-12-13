import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { eventHubFor } from "../src/event-hub";
import { EVENTS_QUEUE, type EventsMessage } from "../src/event-publisher";
import { EVENTS_EXTENSION } from "../src/events-extension";
import { callTool, callToolEliciting, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// STEP 15, stage 7 and end to end: the MCP Events extension methods and the
// fallback tools, called over MCP through the Worker as Claude or ChatGPT
// would. The events queue is CAPTURED (EVENTS.send is replaced), so no
// background consumer races a test; a test hands the captured messages to the
// Worker's own queue() handler when it wants them published.

vi.setConfig({ testTimeout: 180_000 });

let adminA: Connection;
let memberA: Connection;
let adminB: Connection;
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(3)))}`;

let sent: EventsMessage[] = [];
beforeEach(() => {
  sent = [];
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body) => {
    sent.push(body as EventsMessage);
    return undefined as never;
  });
});
afterEach(() => vi.restoreAllMocks());

beforeAll(async () => {
  [adminA, adminB] = await Promise.all([connectNewUser("Evt Tools A Admin"), connectNewUser("Evt Tools B Admin")]);
  memberA = await connectNewUser("Evt Tools A Member", { joinOrgId: adminA.orgId, role: "member" });
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
});

async function ok(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, JSON.stringify(message.result.content)).toBe(false);
  return message.result;
}

const order = (who: Connection) => ok(who, "create_order", { customer: "Indus Grocers", items: [{ product: "Sugar 1kg", quantity: 1 }] });

/** Hands the captured messages to the Worker's queue() handler, as the queue would. */
async function publishCaptured() {
  const bodies = sent.splice(0);
  if (bodies.length === 0) return;
  const batch = createMessageBatch(EVENTS_QUEUE, bodies.map((body, i) => ({ id: `cap-${Date.now()}-${i}`, timestamp: new Date(), attempts: 1, body })));
  await worker.queue(batch);
  const result = await getQueueResult(batch, createExecutionContext());
  expect(result.retryMessages).toEqual([]);
}

const ev = (who: Connection, method: string, params: Record<string, unknown>) => rpc(who, method, params, typeof params.name === "string" ? params.name : undefined);

describe("the Events extension", () => {
  it("is advertised in server/discover and lists both events with poll and webhook delivery (no push)", async () => {
    const discover = await rpc(adminA, "server/discover");
    expect(discover.result.capabilities.extensions?.[EVENTS_EXTENSION]).toEqual({});
    const list = await rpc(adminA, "events/list");
    expect(list.result.events.map((e: any) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of list.result.events) {
      expect(e.delivery).toEqual(["poll", "webhook"]);
      expect(e.payloadSchema.properties).toHaveProperty("orgId");
      expect(Object.keys(e.payloadSchema.properties)).not.toEqual(expect.arrayContaining(["email"]));
    }
    const orderSchema = list.result.events[0].payloadSchema.properties;
    for (const key of ["email", "phone", "address", "city"]) expect(orderSchema).not.toHaveProperty(key);
  });

  it("answers events/stream (push, not implemented) with method not found", async () => {
    const message = await ev(adminA, "events/stream", { name: "order.created", arguments: {}, cursor: null });
    expect(message.error?.code).toBe(-32601);
  });

  it("polls: null cursor starts from now, then returns the company's new events once, newest last", async () => {
    const start = await ev(adminA, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    expect(start.result).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false, nextPollMs: 5000 });
    const created = (await order(adminA)).structuredContent;
    const next = await ev(adminA, "events/poll", { name: "order.created", arguments: {}, cursor: start.result.cursor });
    expect(next.result.events).toHaveLength(1);
    expect(next.result.events[0]).toMatchObject({ name: "order.created", data: { orgId: adminA.orgId, order_id: created.order_id } });
    expect(next.result.events[0].eventId).toMatch(/^evt_/);
    const again = await ev(adminA, "events/poll", { name: "order.created", arguments: {}, cursor: next.result.cursor });
    expect(again.result.events).toEqual([]);
  });

  it("never shows company B company A's events, even with A's cursor", async () => {
    const start = await ev(adminA, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    await order(adminA);
    const asB = await ev(adminB, "events/poll", { name: "order.created", arguments: {}, cursor: "c0" });
    expect(asB.result.events.every((e: any) => e.data.orgId === adminB.orgId)).toBe(true);
    const withACursor = await ev(adminB, "events/poll", { name: "order.created", arguments: {}, cursor: start.result.cursor });
    expect(withACursor.result.events).toEqual([]);
  });

  it("refuses an unknown event, a bad cursor and extra arguments", async () => {
    expect((await ev(adminA, "events/poll", { name: "order.deleted", arguments: {}, cursor: null })).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await ev(adminA, "events/poll", { name: "order.created", arguments: {}, cursor: "eyJhbGciOi" })).error?.code).toBe(-32602);
    expect((await ev(adminA, "events/poll", { name: "order.created", arguments: { orgId: adminB.orgId }, cursor: null })).error?.code).toBe(-32602);
  });

  it("subscribes a webhook for an admin after the challenge, and unsubscribes it", async () => {
    const url = "https://ext.example.net/ok";
    const sub = await ev(adminA, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret: SECRET } });
    expect(sub.error, JSON.stringify(sub.error)).toBeUndefined();
    expect(sub.result).toMatchObject({ resultType: "complete", truncated: false, deliveryStatus: { active: true } });
    expect(sub.result.id).toMatch(/^sub_[0-9A-Z]{20}$/);
    expect(Date.parse(sub.result.refreshBefore)).toBeGreaterThan(Date.now());
    expect((await eventHubFor(adminA).listFor(adminA.orgId, adminA.userId)).map((s) => s.id)).toContain(sub.result.id);
    const un = await ev(adminA, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } });
    expect(un.error).toBeUndefined();
    expect(un.result).toMatchObject({ resultType: "complete" });
    expect((await eventHubFor(adminA).listFor(adminA.orgId, adminA.userId)).map((s) => s.id)).not.toContain(sub.result.id);
  });

  it("refuses a member, http, a private host, a bad secret and an endpoint that fails the challenge", async () => {
    const base = { name: "order.created", arguments: {} };
    expect((await ev(memberA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "https://m.example.net/ok", secret: SECRET } })).error?.code).toBe(-32024);
    expect((await ev(adminA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "http://m.example.net/ok", secret: SECRET } })).error?.code).toBe(-32602);
    expect((await ev(adminA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "https://169.254.169.254/ok", secret: SECRET } })).error?.code).toBe(-32602);
    expect((await ev(adminA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "https://internal.example.net/ok", secret: SECRET } })).error?.code).toBe(-32602);
    expect((await ev(adminA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "https://m.example.net/ok", secret: "whsec_short" } })).error?.code).toBe(-32602);
    expect((await ev(adminA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "https://m.example.net/no-echo", secret: SECRET } })).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    expect((await ev(adminA, "events/subscribe", { ...base, delivery: { mode: "webhook", url: "https://m.example.net/redirect", secret: SECRET } })).error).toMatchObject({ code: -32027, data: { reason: "redirect" } });
  });
});

describe("list_recent_events (the fallback for clients without Events)", () => {
  it("lists the company's events newest first, with IDs, limited, and no personal data", async () => {
    const first = (await order(adminA)).structuredContent;
    const second = (await order(adminA)).structuredContent;
    const result = await ok(adminA, "list_recent_events", { limit: 2, event: "order.created" });
    expect(result.structuredContent.count).toBe(2);
    expect(result.structuredContent.events.map((e: any) => e.data.order_id)).toEqual([second.order_id, first.order_id]);
    for (const e of result.structuredContent.events) {
      expect(e.event_id).toMatch(/^evt_/);
      expect(Object.keys(e.data).sort()).toEqual(["currency", "customer", "line_count", "order_date", "order_id", "orgId", "total"]);
    }
    expect(result.content[0].text).toContain("<business-data>");
  });

  it("never lists company A's events for company B (the same answer as a company with none of them)", async () => {
    await order(adminA);
    const asB = await ok(adminB, "list_recent_events", { limit: 50 });
    expect(asB.structuredContent.events.every((e: any) => e.data.orgId === adminB.orgId)).toBe(true);
    expect(JSON.stringify(asB.structuredContent)).not.toContain(adminA.orgId);
  });

  it("refuses extra fields such as a company ID", async () => {
    const message = await callTool(adminA, "list_recent_events", { org_id: adminB.orgId });
    expect(errorText(message)).toMatch(/org_id|Unrecognized|unrecognized/);
  });
});

describe("create_order publishes in the background", () => {
  it("returns before any webhook is called, even with a slow subscriber; the event goes out from the queue", async () => {
    const sub = await ok(adminA, "subscribe_event_webhook", { event: "order.created", url: "https://slow-tool.example.net/slow" });
    const id = sub.structuredContent.subscription_id;
    const created = (await order(adminA)).structuredContent;
    // The tool answered; the delivery hasn't happened: one publish message is waiting.
    expect(sent.filter((m) => m.kind === "publish")).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "publish", tenant: { orgId: adminA.orgId, userId: adminA.userId } });
    const recent = await ok(adminA, "list_recent_events", { limit: 1, event: "order.created" });
    expect(recent.structuredContent.events[0]).toMatchObject({ published: false, data: { order_id: created.order_id } });
    // Now the queue runs it: the slow webhook times out there, not in create_order.
    await publishCaptured();
    expect(await eventHubFor(adminA).getFor(adminA.orgId, adminA.userId, id)).toMatchObject({ lastError: "timeout" });
    const after = await ok(adminA, "list_recent_events", { limit: 5, event: "order.created" });
    expect(after.structuredContent.events.find((e: any) => e.data.order_id === created.order_id).published).toBe(true);
    await eventHubFor(adminA).removeFor(adminA.orgId, adminA.userId, id);
  });
});

describe("set_monthly_sales_threshold and sales.threshold_reached, live in one chat", () => {
  it("lets an admin set the threshold just above this month's total, then one order crosses it once", async () => {
    expect(errorText(await callTool(memberA, "set_monthly_sales_threshold", { threshold: 100 }))).toMatch(/Forbidden \(403\)/);
    const look = await ok(adminA, "set_monthly_sales_threshold", {});
    expect(look.structuredContent.changed).toBe(false);
    const target = Number(look.structuredContent.month_total) + 1;
    const set = await ok(adminA, "set_monthly_sales_threshold", { threshold: target });
    expect(set.structuredContent).toMatchObject({ changed: true, threshold: target.toFixed(2), remaining_to_threshold: "1.00" });
    const crossing = (await order(adminA)).structuredContent;
    await order(adminA);
    const events = await ok(adminA, "list_recent_events", { event: "sales.threshold_reached", limit: 50 });
    const mine = events.structuredContent.events.filter((e: any) => e.data.threshold === target.toFixed(2));
    expect(mine).toHaveLength(1);
    expect(mine[0].data).toMatchObject({ orgId: adminA.orgId, order_id: crossing.order_id, month: new Date().toISOString().slice(0, 7) });
    // Company B sees none of it.
    const asB = await ok(adminB, "list_recent_events", { event: "sales.threshold_reached", limit: 50 });
    expect(asB.structuredContent.count).toBe(0);
  });
});

describe("webhook subscription tools", () => {
  it("subscribes for an admin with a one-time signing key, renews without a new key, and refuses a member and a private host", async () => {
    const url = "https://tool.example.net/ok";
    const first = await ok(adminA, "subscribe_event_webhook", { event: "order.created", url });
    expect(first.structuredContent).toMatchObject({ created: true, event: "order.created", url });
    expect(first.structuredContent.signing_key).toMatch(/^whsec_/);
    expect(first.structuredContent.subscription_id).toMatch(/^sub_[0-9A-Z]{20}$/);
    const again = await ok(adminA, "subscribe_event_webhook", { event: "order.created", url });
    expect(again.structuredContent).toMatchObject({ created: false, signing_key: null, subscription_id: first.structuredContent.subscription_id });
    expect(errorText(await callTool(memberA, "subscribe_event_webhook", { event: "order.created", url }))).toMatch(/Forbidden \(403\)/);
    expect(errorText(await callTool(adminA, "subscribe_event_webhook", { event: "order.created", url: "https://localhost/ok" }))).toMatch(/local or reserved/);
    expect(errorText(await callTool(adminA, "subscribe_event_webhook", { event: "order.created", url: "https://tool.example.net/no-echo" }))).toMatch(/challenge/);
  });

  it("lists only the caller's own subscriptions, never a key, and never another company's", async () => {
    const url = "https://list.example.net/ok";
    const made = await ok(adminA, "subscribe_event_webhook", { event: "sales.threshold_reached", url });
    const mine = await ok(adminA, "list_event_subscriptions", {});
    expect(mine.structuredContent.subscriptions.map((s: any) => s.subscription_id)).toContain(made.structuredContent.subscription_id);
    expect(JSON.stringify(mine.structuredContent)).not.toContain("whsec_");
    const theirs = await ok(adminB, "list_event_subscriptions", {});
    expect(theirs.structuredContent.subscriptions.map((s: any) => s.subscription_id)).not.toContain(made.structuredContent.subscription_id);
  });

  it("unsubscribes only after the user confirms in the sealed form; another company gets the same answer as an unknown ID", async () => {
    const url = "https://unsub.example.net/ok";
    const id = (await ok(adminA, "subscribe_event_webhook", { event: "order.created", url })).structuredContent.subscription_id;
    // Company B, and an unknown ID: the same not-found answer.
    const fromB = errorText(await callToolEliciting(adminB, "unsubscribe_event_webhook", { subscription_id: id }));
    const unknown = errorText(await callToolEliciting(adminB, "unsubscribe_event_webhook", { subscription_id: "sub_00000000000000000000" }));
    expect(fromB.replace(id, "X")).toBe(unknown.replace("sub_00000000000000000000", "X"));
    // A client without forms (step 16): a confirmation code, nothing removed yet.
    const noForms = (await callTool(adminA, "unsubscribe_event_webhook", { subscription_id: id })).result;
    expect(noForms.structuredContent).toMatchObject({ subscription_id: id, removed: false, status: "confirmation_needed" });
    expect(noForms.content[0].text).toMatch(/Nothing has been removed yet/);
    // Asked, then declined: still there.
    const asked = await callToolEliciting(adminA, "unsubscribe_event_webhook", { subscription_id: id });
    expect(asked.result.resultType).toBe("input_required");
    const declined = await callToolEliciting(adminA, "unsubscribe_event_webhook", { subscription_id: id }, { requestState: asked.result.requestState, inputResponses: { confirm: { action: "decline" } } });
    expect(declined.result.structuredContent.removed).toBe(false);
    // The sealed state is bound to this user: another admin of A can't reuse it.
    const otherAdmin = await connectNewUser("Evt Tools A Admin 2", { joinOrgId: adminA.orgId, role: "admin" });
    const accept = { confirm: { action: "accept", content: { confirm: true } } };
    const replay = await callToolEliciting(otherAdmin, "unsubscribe_event_webhook", { subscription_id: id }, { requestState: asked.result.requestState, inputResponses: accept });
    expect(errorText(replay)).toMatch(/No subscription/);
    // Asked, then accepted: removed.
    const asked2 = await callToolEliciting(adminA, "unsubscribe_event_webhook", { subscription_id: id });
    const done = await callToolEliciting(adminA, "unsubscribe_event_webhook", { subscription_id: id }, { requestState: asked2.result.requestState, inputResponses: accept });
    expect(done.result.structuredContent).toMatchObject({ subscription_id: id, removed: true });
    expect((await ok(adminA, "list_event_subscriptions", {})).structuredContent.subscriptions.map((s: any) => s.subscription_id)).not.toContain(id);
  });
});
