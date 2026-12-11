import { env } from "cloudflare:workers";
import { inSpan } from "./trace";
import { z } from "zod";
import { forTenant } from "./db";
import { eventHubFor, type Subscription } from "./event-hub";
import { eventById, markPublished, toOccurrence, unpublishedEvents, type StoredEvent } from "./events";
import { currentRole, TenantEnvelopeSchema, type TenantEnvelope } from "./tenant";
import { defaultTransport, deliver, type Transport } from "./webhook";
import { SERVICE_IDENTITIES } from "./service-identity";

// THE EVENTS PUBLISHER (step 15): the consumer of learn-mcp-step-18-events.
//
// Why a queue: create_order must never wait for a subscriber. It writes its
// events to the outbox in its own transaction and, AFTER the commit, sends one
// small message here: "publish company X's outbox". The consumer then:
//
//   1. reads the company's UNPUBLISHED outbox rows (all of them, oldest first,
//      so an earlier event whose message was lost goes out now too);
//   2. for each event, finds the company's subscribers in its EventHub
//      (one Durable Object per company);
//   3. AUTHORITY AT RUN TIME: re-checks each subscriber in D1 right before
//      sending. Still a member AND still an admin (only admins may subscribe a
//      webhook)? If not, the subscription is dropped and nothing is sent;
//   4. skips a subscriber this event was already delivered to (a message
//      retried after a crash), and signs and sends the rest;
//   5. a delivery that fails is retried on its own through the queue (a
//      "redeliver" message, with backoff), so one bad endpoint never holds up
//      the others or the outbox;
//   6. marks the row published.
//
// AT LEAST ONCE: if anything throws before step 6, the whole message is
// retried, and some subscribers may get an event twice. Every delivery carries
// the event's ID (eventId), so receivers drop copies; step 4 avoids most.
// A failed queue SEND after a commit loses nothing either: the row stays
// unpublished, and the next publish for that company (the next order, or a
// list_recent_events / events/poll call that notices an old unpublished row)
// delivers it.

export const EVENTS_QUEUE = "learn-mcp-step-18-events";
export const EVENTS_DLQ = "learn-mcp-step-18-events-dlq";
/** Step 18: the staging Worker's own events queues (wrangler.jsonc env.staging). */
export const EVENTS_QUEUE_STAGING = "learn-mcp-step-18-staging-events";
export const EVENTS_DLQ_STAGING = "learn-mcp-step-18-staging-events-dlq";
/** Rows per publish run; more are handled by a follow-up message. */
const PAGE = 50;
/** A failed delivery is tried this many times in all (the extension suggests 3 to 5). */
export const MAX_ATTEMPTS = 4;

const PublishMessage = z.object({ kind: z.literal("publish"), tenant: TenantEnvelopeSchema }).strict();
const RedeliverMessage = z
  .object({
    kind: z.literal("redeliver"),
    tenant: TenantEnvelopeSchema,
    eventId: z.string().regex(/^evt_[0-9A-Z]{20}$/),
    subscriptionId: z.string().regex(/^sub_[0-9A-Z]{20}$/),
    // webhook-id stays the same across retries of one message (Standard Webhooks).
    messageId: z.string().regex(/^msg_[0-9A-Za-z_]{8,60}$/),
    attempt: z.number().int().min(2).max(MAX_ATTEMPTS),
  })
  .strict();
export type PublishMessage = z.infer<typeof PublishMessage>;
export type RedeliverMessage = z.infer<typeof RedeliverMessage>;
export type EventsMessage = PublishMessage | RedeliverMessage;

/** Delay before attempt n (2, 3, 4): 30 s, 2 min, 8 min, within the spec's 10 to 15 minutes. */
export function redeliveryDelaySeconds(attempt: number): number {
  return 30 * 4 ** (attempt - 2);
}

export interface PublisherDeps {
  transport: Transport;
  send(message: EventsMessage, delaySeconds?: number): Promise<void>;
  role(orgId: string, userId: string): Promise<"member" | "admin" | null>;
}

export function defaultDeps(): PublisherDeps {
  return {
    transport: defaultTransport(),
    send: async (message, delaySeconds) => {
      // Step 17: a custom span around the send (the message carries only the tenant envelope).
      await inSpan("queue.send", { "queue.name": "events", "org.id": message.tenant.orgId, "request.id": message.tenant.requestId }, () =>
        env.EVENTS.send(message, delaySeconds ? { delaySeconds } : undefined),
      );
    },
    role: (orgId, userId) => currentRole(env.AUTH_DB, orgId, userId),
  };
}

/**
 * Called by every path that saved an order, AFTER its transaction committed.
 * Never throws: the order is saved, and an event whose message is lost here
 * is still in the outbox and goes out with the company's next publish.
 */
export async function kickPublisher(tenant: TenantEnvelope, send: PublisherDeps["send"] = defaultDeps().send): Promise<boolean> {
  try {
    await send({ kind: "publish", tenant: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId } });
    return true;
  } catch (err) {
    console.error("events publish message not sent; the outbox keeps the events", { error: err instanceof Error ? err.name : "unknown", requestId: tenant.requestId });
    return false;
  }
}

function webhookMessageId(): string {
  return `msg_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

/** May this subscriber still receive the company's events? Removed or demoted: no. */
async function stillAllowed(deps: PublisherDeps, orgId: string, sub: Subscription): Promise<boolean> {
  return (await deps.role(orgId, sub.userId)) === "admin";
}

/** One attempt to one subscriber. Returns true if it is done (sent, skipped or given up). */
async function attempt(
  deps: PublisherDeps,
  tenant: TenantEnvelope,
  sub: Subscription,
  event: StoredEvent,
  messageId: string,
  attemptNo: number,
): Promise<void> {
  const hub = eventHubFor(tenant);
  const orgId = tenant.orgId;
  if (!(await stillAllowed(deps, orgId, sub))) {
    await hub.drop(orgId, sub.id);
    console.log("events subscription dropped: subscriber no longer an admin of the company", { actor: SERVICE_IDENTITIES.eventsPublisher.id, requestId: tenant.requestId });
    return;
  }
  if (await hub.alreadyDelivered(orgId, sub.id, event.event_id)) return;
  const result = await deliver(sub.url, sub.secret, messageId, sub.id, { ...toOccurrence(event) }, deps.transport);
  await hub.record(orgId, sub.id, event.event_id, result.ok ? { ok: true } : { ok: false, error: result.error });
  if (result.ok) return;
  // Not retried: a blocked address, and 410 Gone / 413 Too Large (spec).
  const final = result.error === "blocked_address" || result.status === 410 || result.status === 413 || attemptNo >= MAX_ATTEMPTS;
  if (final) return;
  await deps.send(
    { kind: "redeliver", tenant, eventId: event.event_id, subscriptionId: sub.id, messageId, attempt: attemptNo + 1 },
    redeliveryDelaySeconds(attemptNo + 1),
  );
}

/** Publishes everything unpublished for the envelope's company. */
export async function publishCompany(tenant: TenantEnvelope, deps: PublisherDeps = defaultDeps()): Promise<{ published: number }> {
  const orgId = tenant.orgId;
  const scope = { orgId, placement: {} };
  const events = await forTenant(scope, (db) => unpublishedEvents(db, orgId, PAGE), { readOnly: true });
  const hub = eventHubFor(tenant);
  for (const event of events) {
    // sales.threshold_reached: once per month and threshold, remembered in
    // the company's EventHub. A second copy is marked published, not sent.
    let send = true;
    if (event.type === "sales.threshold_reached") {
      const data = event.payload as { month: string; threshold: string };
      send = await hub.claimThreshold(orgId, data.month, data.threshold);
      // A retried message whose first run already claimed it: deliver anyway
      // to anyone it didn't reach yet (alreadyDelivered skips the others).
      if (!send) send = (await hub.lastThreshold(orgId, data.month)) === data.threshold;
    }
    if (send) {
      for (const sub of await hub.subscribersOf(orgId, event.type)) {
        await attempt(deps, tenant, sub, event, webhookMessageId(), 1);
      }
    }
    await forTenant(scope, (db) => markPublished(db, orgId, event.event_id));
  }
  if (events.length === PAGE) await deps.send({ kind: "publish", tenant });
  return { published: events.length };
}

/** One retry of one delivery. */
export async function redeliver(msg: RedeliverMessage, deps: PublisherDeps = defaultDeps()): Promise<void> {
  const orgId = msg.tenant.orgId;
  const sub = await eventHubFor(msg.tenant).subscription(orgId, msg.subscriptionId);
  if (!sub) return; // unsubscribed, expired or dropped since
  const event = await forTenant({ orgId, placement: {} }, (db) => eventById(db, orgId, msg.eventId), { readOnly: true });
  if (!event) return;
  await attempt(deps, msg.tenant, sub, event, msg.messageId, msg.attempt);
}

/** The queue() entry for both events queues. */
export async function handleEventsBatch(batch: MessageBatch<unknown>, deps: PublisherDeps = defaultDeps()): Promise<void> {
  for (const message of batch.messages) {
    if (batch.queue === EVENTS_DLQ || batch.queue === EVENTS_DLQ_STAGING) {
      // Out of retries: the event is still in the outbox (events/poll and
      // list_recent_events show it); log without any payload and let it go.
      console.error("events message gave up after its retries", { kind: (message.body as { kind?: string })?.kind ?? "unknown" });
      message.ack();
      continue;
    }
    const body = message.body as { kind?: string };
    const parsed = body?.kind === "redeliver" ? RedeliverMessage.safeParse(body) : PublishMessage.safeParse(body);
    if (!parsed.success) {
      console.error("events message refused: malformed");
      message.ack();
      continue;
    }
    try {
      if (parsed.data.kind === "publish") await publishCompany(parsed.data.tenant, deps);
      else await redeliver(parsed.data, deps);
      message.ack();
    } catch (err) {
      console.error("events message failed; will retry", { error: err instanceof Error ? err.name : "unknown", requestId: parsed.data.tenant.requestId });
      message.retry({ delaySeconds: 10 * message.attempts });
    }
  }
}

export function isEventsQueue(queue: string): boolean {
  return queue === EVENTS_QUEUE || queue === EVENTS_DLQ || queue === EVENTS_QUEUE_STAGING || queue === EVENTS_DLQ_STAGING;
}
