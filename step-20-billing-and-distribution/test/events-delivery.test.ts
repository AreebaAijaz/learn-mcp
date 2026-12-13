import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createOrder } from "../src/create-order";
import { forTenant } from "../src/db";
import { eventHubFor, subscriptionId, type EventHub } from "../src/event-hub";
import { EVENTS_QUEUE, handleEventsBatch, kickPublisher, publishCompany, redeliver, type EventsMessage, type PublisherDeps } from "../src/event-publisher";
import { recentEvents } from "../src/events";
import { currentRole } from "../src/tenant";
import { checkWebhookUrl, deliver, signDelivery, testTransport, verifyDelivery, verifyEndpoint, type Transport } from "../src/webhook";
import { seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";

// STEP 15, stages 4 to 6: the publisher (queue consumer), the per-company
// EventHub, webhook delivery and its guards. The publisher is called directly
// with recording dependencies: a transport that records every request (the
// pretend Internet in src/webhook.ts behind it), a queue send that records
// messages, and the REAL membership check against D1.

vi.setConfig({ testTimeout: 180_000 });

let adminA: Connection;
let adminB: Connection;
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const today = () => new Date().toISOString().slice(0, 10);
const envelope = (who: { orgId: string; userId: string }) => ({ orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() });
const scope = (orgId: string) => ({ orgId, database: "HYPERDRIVE" as const });

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function recordingDeps(): PublisherDeps & { calls: Recorded[]; sent: Array<{ message: EventsMessage; delaySeconds?: number }> } {
  const calls: Recorded[] = [];
  const sent: Array<{ message: EventsMessage; delaySeconds?: number }> = [];
  const transport: Transport = {
    resolve: testTransport.resolve,
    async fetch(url, init) {
      calls.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body: String(init.body) });
      return testTransport.fetch(url, init);
    },
  };
  return {
    calls,
    sent,
    transport,
    send: async (message, delaySeconds) => {
      sent.push({ message, delaySeconds });
    },
    role: (orgId, userId) => currentRole(env.AUTH_DB, orgId, userId),
  };
}

async function orderIn(orgId: string) {
  return forTenant(scope(orgId), (db) => createOrder(db, orgId, "user-evt", { customer: "Indus Grocers", orderDate: today(), items: [{ product: "Sugar 1kg", quantity: 1 }] }));
}

async function subscribe(who: { orgId: string; userId: string }, url: string, name: "order.created" | "sales.threshold_reached" = "order.created") {
  const id = await subscriptionId(who.userId, url, name);
  const saved = await eventHubFor(who).upsert(who.orgId, { id, userId: who.userId, url, name, secret: SECRET, ttlMs: 3_600_000 });
  expect(saved.ok).toBe(true);
  return id;
}

/** Publishes everything waiting for the company, so each test starts from a clean outbox. */
async function drain(who: { orgId: string; userId: string }) {
  const deps = recordingDeps();
  await publishCompany(envelope(who), deps);
}

const unpublished = async (orgId: string) => (await forTenant(scope(orgId), (db) => recentEvents(db, orgId, 50), { readOnly: true })).filter((e) => e.published_at === null);

beforeAll(async () => {
  [adminA, adminB] = await Promise.all([connectNewUser("Events A Admin"), connectNewUser("Events B Admin")]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
});

describe("publishing an order.created event to a webhook subscriber", () => {
  it("sends it signed, with its event ID and the subscription ID, then marks it published", async () => {
    const url = "https://hooks-a.example.net/ok";
    const id = await subscribe(adminA, url);
    await drain(adminA);
    const created = await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);

    const toA = deps.calls.filter((c) => c.url === url);
    expect(toA).toHaveLength(1);
    const body = JSON.parse(toA[0]!.body);
    expect(body).toMatchObject({ name: "order.created", data: { orgId: adminA.orgId, order_id: created.order_id, customer: "Indus Grocers" } });
    expect(body.eventId).toMatch(/^evt_[0-9A-Z]{20}$/);
    expect(toA[0]!.headers["x-mcp-subscription-id"]).toBe(id);
    expect(toA[0]!.headers["webhook-id"]).toMatch(/^msg_/);
    expect(await verifyDelivery(SECRET, toA[0]!.headers, toA[0]!.body)).toBe(true);
    expect(await unpublished(adminA.orgId)).toEqual([]);
    const status = await eventHubFor(adminA).getFor(adminA.orgId, adminA.userId, id);
    expect(status).toMatchObject({ deliveries: 1, lastError: null });
  });

  it("never sends company A's events to company B's subscriber, and B can't see A's subscription", async () => {
    const urlA = "https://iso-a.example.net/ok";
    const urlB = "https://iso-b.example.net/ok";
    const idA = await subscribe(adminA, urlA);
    await subscribe(adminB, urlB);
    await drain(adminA);
    await drain(adminB);
    await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.some((c) => c.url === urlA)).toBe(true);
    expect(deps.calls.some((c) => c.url === urlB)).toBe(false);
    // B's hub knows nothing of A's subscription: the same answer as an unknown ID.
    const hubB = eventHubFor(adminB);
    expect(await hubB.getFor(adminB.orgId, adminB.userId, idA)).toBeNull();
    expect(await hubB.getFor(adminB.orgId, adminB.userId, "sub_00000000000000000000")).toBeNull();
    expect(await hubB.removeFor(adminB.orgId, adminB.userId, idA)).toBe(false);
    expect((await hubB.listFor(adminB.orgId, adminB.userId)).map((s) => s.id)).not.toContain(idA);
    // A's hub refuses to be called for company B (defence in depth).
    await runInDurableObject(eventHubFor(adminA), (hub: EventHub) => {
      expect(() => hub.listFor(adminB.orgId, adminB.userId)).toThrow(/different company/);
    });
  });

  it("ignores a duplicate delivery by event ID: a retried publish does not send the same event again", async () => {
    const url = "https://dup.example.net/ok";
    await subscribe(adminA, url);
    await drain(adminA);
    const created = await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.filter((c) => c.url === url)).toHaveLength(1);
    // The queue delivers the same message again after a crash before the
    // publish mark: put the row back to unpublished and publish again.
    await asOwnerFor(adminA.orgId, (q) =>
      q(`UPDATE event_outbox SET published_at = NULL WHERE org_id = $1 AND payload->>'order_id' = $2`, [adminA.orgId, created.order_id]),
    );
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.filter((c) => c.url === url)).toHaveLength(1);
  });
});

describe("authority at delivery time", () => {
  it("sends nothing to a subscriber removed from the company, and drops the subscription", async () => {
    const leaver = await connectNewUser("Events Leaver", { joinOrgId: adminA.orgId, role: "admin" });
    const url = "https://leaver.example.net/ok";
    const id = await subscribe(leaver, url);
    await drain(adminA);
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(leaver.userId, adminA.orgId).run();
    await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.filter((c) => c.url === url)).toEqual([]);
    expect(await eventHubFor(adminA).subscription(adminA.orgId, id)).toBeNull();
  });

  it("sends nothing to a subscriber demoted to member, and drops the subscription", async () => {
    const demoted = await connectNewUser("Events Demoted", { joinOrgId: adminA.orgId, role: "admin" });
    const url = "https://demoted.example.net/ok";
    const id = await subscribe(demoted, url);
    await drain(adminA);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(demoted.userId, adminA.orgId).run();
    await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.filter((c) => c.url === url)).toEqual([]);
    expect(await eventHubFor(adminA).subscription(adminA.orgId, id)).toBeNull();
  });
});

describe("failures never lose an event", () => {
  it("a failing webhook is retried on its own through the queue, and the event is still marked published", async () => {
    const url = "https://failing.example.net/fail";
    const id = await subscribe(adminA, url);
    await drain(adminA);
    await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    expect(await eventHubFor(adminA).getFor(adminA.orgId, adminA.userId, id)).toMatchObject({ lastError: "http_5xx", deliveries: 0 });
    const retry = deps.sent.find((s) => s.message.kind === "redeliver" && s.message.subscriptionId === id);
    expect(retry).toMatchObject({ delaySeconds: 30, message: { attempt: 2 } });
    expect(await unpublished(adminA.orgId)).toEqual([]);
    // The redelivery keeps the same webhook-id, and the last attempt sends no further retry.
    const msg = retry!.message as Extract<EventsMessage, { kind: "redeliver" }>;
    const last = recordingDeps();
    await redeliver({ ...msg, attempt: 4 }, last);
    expect(last.calls.filter((c) => c.url === url).map((c) => c.headers["webhook-id"])).toEqual([msg.messageId]);
    expect(last.sent).toEqual([]);
  });

  it("a slow webhook times out after 5 seconds and is recorded, without failing the publish", async () => {
    const url = "https://slow.example.net/slow";
    const id = await subscribe(adminA, url);
    await drain(adminA);
    await orderIn(adminA.orgId);
    const deps = recordingDeps();
    const started = Date.now();
    await publishCompany(envelope(adminA), deps);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
    expect(await eventHubFor(adminA).getFor(adminA.orgId, adminA.userId, id)).toMatchObject({ lastError: "timeout" });
    expect(await unpublished(adminA.orgId)).toEqual([]);
    await eventHubFor(adminA).removeFor(adminA.orgId, adminA.userId, id);
  });

  it("a failed queue send after the commit loses nothing: the event waits in the outbox and goes out with the next publish", async () => {
    const url = "https://lost-send.example.net/ok";
    await subscribe(adminA, url);
    await drain(adminA);
    const created = await orderIn(adminA.orgId);
    const sentOk = await kickPublisher(envelope(adminA), async () => {
      throw new Error("queue unavailable");
    });
    expect(sentOk).toBe(false);
    const waiting = await unpublished(adminA.orgId);
    expect(waiting.map((e) => e.payload.order_id)).toContain(created.order_id);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    const delivered = deps.calls.filter((c) => c.url === url).map((c) => JSON.parse(c.body).data.order_id);
    expect(delivered).toContain(created.order_id);
    expect(await unpublished(adminA.orgId)).toEqual([]);
  });

  it("a publish message that fails is retried by the queue, and the retry delivers the event", async () => {
    const url = "https://retry.example.net/ok";
    await subscribe(adminA, url);
    await drain(adminA);
    const created = await orderIn(adminA.orgId);
    const failing = { ...recordingDeps(), role: async () => Promise.reject(new Error("D1 unavailable")) };
    const body = { kind: "publish", tenant: envelope(adminA) };
    const batch = createMessageBatch(EVENTS_QUEUE, [{ id: "m-1", timestamp: new Date(), attempts: 1, body }]);
    const ctx = createExecutionContext();
    await handleEventsBatch(batch, failing);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m-1"]);
    expect((await unpublished(adminA.orgId)).map((e) => e.payload.order_id)).toContain(created.order_id);

    const deps = recordingDeps();
    const again = createMessageBatch(EVENTS_QUEUE, [{ id: "m-1", timestamp: new Date(), attempts: 2, body }]);
    await handleEventsBatch(again, deps);
    const second = await getQueueResult(again, createExecutionContext());
    expect(second.explicitAcks).toEqual(["m-1"]);
    expect(deps.calls.filter((c) => c.url === url).map((c) => JSON.parse(c.body).data.order_id)).toContain(created.order_id);
  });

  it("refuses a malformed or cross-shaped message without touching data", async () => {
    const batch = createMessageBatch(EVENTS_QUEUE, [{ id: "bad-1", timestamp: new Date(), attempts: 1, body: { kind: "publish", tenant: { orgId: "x:y", userId: "u", requestId: "nope" } } }]);
    const deps = recordingDeps();
    await handleEventsBatch(batch, deps);
    const result = await getQueueResult(batch, createExecutionContext());
    expect(result.explicitAcks).toEqual(["bad-1"]);
    expect(deps.calls).toEqual([]);
  });
});

describe("sales.threshold_reached is delivered once per month", () => {
  it("delivers the threshold event once, even if it is published again, and remembers the threshold in the EventHub", async () => {
    const url = "https://threshold.example.net/ok";
    await subscribe(adminA, url, "sales.threshold_reached");
    await drain(adminA);
    const month = today().slice(0, 7);
    const [{ t }] = (await asOwnerFor(adminA.orgId, (q) =>
      q(
        `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS t FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
        [adminA.orgId, month],
      ),
    )) as [{ t: string }];
    const threshold = (Number(t) + 1).toFixed(2);
    await forTenant(scope(adminA.orgId), (db) =>
      db.query(
        `INSERT INTO company_settings (org_id, monthly_sales_threshold, updated_by) VALUES ($1, $2::numeric, 'a')
         ON CONFLICT (org_id) DO UPDATE SET monthly_sales_threshold = $2::numeric`,
        [adminA.orgId, threshold],
      ),
    );
    await orderIn(adminA.orgId);
    const deps = recordingDeps();
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.filter((c) => c.url === url)).toHaveLength(1);
    expect(await eventHubFor(adminA).lastThreshold(adminA.orgId, month)).toBe(threshold);
    await asOwnerFor(adminA.orgId, (q) => q(`UPDATE event_outbox SET published_at = NULL WHERE org_id = $1 AND type = 'sales.threshold_reached'`, [adminA.orgId]));
    await publishCompany(envelope(adminA), deps);
    await orderIn(adminA.orgId);
    await publishCompany(envelope(adminA), deps);
    expect(deps.calls.filter((c) => c.url === url)).toHaveLength(1);
    // The hub refuses a second claim for the same or a lower threshold this month.
    expect(await eventHubFor(adminA).claimThreshold(adminA.orgId, month, threshold)).toBe(false);
    expect(await eventHubFor(adminA).claimThreshold(adminA.orgId, month, "1.00")).toBe(false);
  });
});

describe("the webhook URL guard", () => {
  it("refuses http, local names, private and reserved addresses, credentials and other ports", async () => {
    const refused = [
      "http://hooks.example.net/ok",
      "https://localhost/ok",
      "https://app.localhost/ok",
      "https://printer.local/ok",
      "https://127.0.0.1/ok",
      "https://10.1.2.3/ok",
      "https://172.20.0.1/ok",
      "https://192.168.1.10/ok",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/ok",
      "https://0.0.0.0/ok",
      "https://[::1]/ok",
      "https://[fd00::1]/ok",
      "https://[fe80::1]/ok",
      "https://[::ffff:10.0.0.1]/ok",
      "https://2130706433/ok",
      "https://internal.example.net/ok", // resolves to 10.0.0.5
      "https://v6-internal.example.net/ok", // resolves to fd00::1
      "https://unknown-host.nowhere/ok", // doesn't resolve
      "https://user:pass@hooks.example.net/ok",
      "https://hooks.example.net:8443/ok",
      "not a url",
    ];
    for (const url of refused) expect((await checkWebhookUrl(url, testTransport)).ok, url).toBe(false);
    expect((await checkWebhookUrl("https://hooks.example.net/ok", testTransport)).ok).toBe(true);
  });

  it("never follows a redirect, and sends with redirect: manual and a timeout", async () => {
    const seen: RequestInit[] = [];
    const t: Transport = { resolve: testTransport.resolve, fetch: async (u, init) => (seen.push(init), testTransport.fetch(u, init)) };
    const result = await deliver("https://hooks.example.net/redirect", SECRET, "msg_test_redirect1", "sub_00000000000000000000", { hello: 1 }, t);
    expect(result).toMatchObject({ ok: false, error: "redirect", status: 302 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.redirect).toBe("manual");
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("re-checks the address before each delivery (a name later pointed at a private address is refused)", async () => {
    const t: Transport = { resolve: async () => ["10.9.9.9"], fetch: async () => new Response("ok") };
    expect(await deliver("https://hooks.example.net/ok", SECRET, "msg_test_rebind01", "sub_00000000000000000000", {}, t)).toMatchObject({ ok: false, error: "blocked_address" });
  });

  it("requires the endpoint to echo the verification challenge", async () => {
    expect(await verifyEndpoint("https://hooks.example.net/ok", SECRET, testTransport)).toEqual({ ok: true });
    expect(await verifyEndpoint("https://hooks.example.net/no-echo", SECRET, testTransport)).toEqual({ ok: false, error: "challenge_failed" });
    expect(await verifyEndpoint("https://hooks.example.net/redirect", SECRET, testTransport)).toEqual({ ok: false, error: "redirect", status: 302 });
  });
});

describe("the delivery signature", () => {
  it("verifies with the shared secret, and fails for a tampered body, another secret or an old timestamp", async () => {
    const body = JSON.stringify({ eventId: "evt_ABCDEFGHJKMNPQRSTVWX", name: "order.created", data: { total: "100.00" } });
    const headers = await signDelivery(SECRET, "msg_sig_test_0001", body);
    expect(headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(await verifyDelivery(SECRET, headers, body)).toBe(true);
    expect(await verifyDelivery(SECRET, headers, body.replace("100.00", "999.00"))).toBe(false);
    expect(await verifyDelivery(SECRET, { ...headers, "webhook-id": "msg_other" }, body)).toBe(false);
    const other = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;
    expect(await verifyDelivery(other, headers, body)).toBe(false);
    const old = await signDelivery(SECRET, "msg_sig_test_0002", body, Math.floor(Date.now() / 1000) - 600);
    expect(await verifyDelivery(SECRET, old, body)).toBe(false);
  });
});
