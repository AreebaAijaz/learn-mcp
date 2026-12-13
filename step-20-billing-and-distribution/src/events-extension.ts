import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { DEFAULT_TTL_MS, eventHubFor, subscriptionId, type SubscriptionView } from "./event-hub";
import { kickPublisher } from "./event-publisher";
import {
  decodeCursor,
  DELIVERY_MODES,
  encodeCursor,
  EVENT_DEFINITIONS,
  eventsAfter,
  hasStaleUnpublished,
  isEventName,
  latestSeq,
  NO_ARGUMENTS_SCHEMA,
  PAYLOAD_SCHEMAS,
  toOccurrence,
  type EventName,
} from "./events";
import { envelopeFrom, type TenantContext } from "./tenant";
import { checkWebhookUrl, checkWebhookUrlShape, secretBytes, verifyEndpoint } from "./webhook";

// THE MCP EVENTS EXTENSION (io.modelcontextprotocol/events, Beta) for this
// server (step 15).
//
// Neither @modelcontextprotocol/server 2.4.0 nor agents 0.35.0 has an Events
// runtime, so this module implements the extension's methods by hand from the
// spec (ext-events, specification/beta/events), as step 14 did for Tasks:
//
//   events/list         the two event definitions, with delivery ["poll", "webhook"]
//   events/poll         the caller's company's events after a cursor
//   events/subscribe    a webhook subscription (company admins only)
//   events/unsubscribe  removes the caller's own webhook subscription
//
// NOT implemented, so NOT advertised: push (events/stream). It needs one
// long-lived stream per subscription; this Worker is stateless (a fresh
// server per request, nothing held between requests), so a client calling
// events/stream gets -32601 Method not found, and no event lists "push".
//
// TENANCY. The company always comes from the verified token (tenant), never
// from params. Poll reads the outbox under row-level security as that
// company; subscriptions live in that company's EventHub. An unknown event
// name gets the same NotFound for everyone.

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
/** The extension's error codes (spec, Error Handling). */
const NOT_FOUND = -32023 as ProtocolErrorCode;
const FORBIDDEN = -32024 as ProtocolErrorCode;
const RESOURCE_EXHAUSTED = -32025 as ProtocolErrorCode;
const CALLBACK_ENDPOINT_ERROR = -32027 as ProtocolErrorCode;

/** Poll no sooner than this (spec: nextPollMs). */
export const NEXT_POLL_MS = 5_000;
export const MAX_POLL_EVENTS = 100;
/** Unpublished events older than this make a poll or list ask the publisher to run again. */
export const STALE_UNPUBLISHED_MS = 60_000;

const Arguments = z.object({}).strict().optional().default({});
const PollParams = z
  .object({
    name: z.string().max(100),
    arguments: Arguments,
    cursor: z.string().max(40).nullable().optional(),
    maxAgeMs: z.number().int().positive().optional(),
    maxEvents: z.number().int().positive().optional(),
  })
  .passthrough();
const SubscribeParams = z
  .object({
    name: z.string().max(100),
    arguments: Arguments,
    delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(500), secret: z.string().max(200) }).strict(),
    cursor: z.string().max(40).nullable().optional(),
    maxAgeMs: z.number().int().positive().optional(),
    ttlMs: z.number().int().positive().nullable().optional(),
  })
  .passthrough();
const UnsubscribeParams = z
  .object({ name: z.string().max(100), arguments: Arguments, delivery: z.object({ url: z.string().max(500) }).passthrough() })
  .passthrough();
const ListParams = z.object({ cursor: z.string().optional() }).passthrough();
const Ack = z.object({}).passthrough();

/** The definitions events/list returns, with JSON Schemas built from the same Zod schemas the server checks. */
export function eventDefinitions() {
  return EVENT_DEFINITIONS.map((d) => ({
    ...d,
    delivery: [...DELIVERY_MODES],
    inputSchema: NO_ARGUMENTS_SCHEMA,
    payloadSchema: z.toJSONSchema(PAYLOAD_SCHEMAS[d.name]),
  }));
}

function requireEvent(name: string): EventName {
  if (!isEventName(name)) throw new ProtocolError(NOT_FOUND, `Unknown event "${name.slice(0, 60)}".`, { kind: "event" });
  return name;
}

/** Bad params, as the spec's InvalidParams. */
function invalid(message: string): never {
  throw new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

/** If the outbox has old unpublished events (a lost queue message), ask the publisher to run again. */
export async function kickIfStale(tenant: TenantContext): Promise<void> {
  try {
    const stale = await forTenant(tenant, (db) => hasStaleUnpublished(db, tenant.orgId, STALE_UNPUBLISHED_MS), { readOnly: true });
    if (stale) await kickPublisher(envelopeFrom(tenant));
  } catch {
    // Best effort only: the read the caller asked for still happens.
  }
}

export function deliveryStatus(s: SubscriptionView) {
  return {
    active: true,
    lastDeliveryAt: s.lastDeliveryAt ? new Date(s.lastDeliveryAt).toISOString() : null,
    lastError: s.lastError,
    failedSince: s.failedSince ? new Date(s.failedSince).toISOString() : null,
  };
}

/** Adds the extension to the server's capabilities and serves its methods for THIS request's tenant. */
export function registerEventsExtension(server: McpServer, tenant: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  server.server.setRequestHandler("events/list", { params: ListParams, result: Ack }, async () => {
    return { resultType: "complete", events: eventDefinitions() };
  });

  server.server.setRequestHandler("events/poll", { params: PollParams, result: Ack }, async (params) => {
    const name = requireEvent(params.name);
    const max = Math.min(params.maxEvents ?? MAX_POLL_EVENTS, MAX_POLL_EVENTS);
    let after: bigint | null = null;
    if (params.cursor !== undefined && params.cursor !== null) {
      after = decodeCursor(params.cursor);
      if (after === null) invalid("cursor is not a cursor this server returned.");
    }
    await kickIfStale(tenant);
    let rows;
    let start: bigint;
    try {
      ({ rows, start } = await forTenant(
        tenant,
        async (db) => {
          // cursor null (or absent) = "start from now": no events, just a cursor.
          if (after === null) return { rows: [], start: await latestSeq(db, tenant.orgId) };
          const notBefore = params.maxAgeMs ? new Date(Date.now() - params.maxAgeMs) : undefined;
          return { rows: await eventsAfter(db, tenant.orgId, name, after, max + 1, notBefore), start: after };
        },
        { readOnly: true },
      ));
    } catch {
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The events could not be read just now. Poll again in a few seconds.");
    }
    const hasMore = rows.length > max;
    const page = rows.slice(0, max);
    const last = page.length > 0 ? BigInt(page[page.length - 1]!.seq) : start;
    return {
      resultType: "complete",
      events: page.map((e) => {
        const { cursor: _c, ...occurrence } = toOccurrence(e);
        return occurrence;
      }),
      cursor: encodeCursor(last),
      truncated: false,
      hasMore,
      nextPollMs: NEXT_POLL_MS,
    };
  });

  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams, result: Ack }, async (params) => {
    const name = requireEvent(params.name);
    // Only company admins may send the company's events to an outside URL.
    if (tenant.role !== "admin") throw new ProtocolError(FORBIDDEN, "Only company admins can subscribe a webhook to the company's events.");
    if (!secretBytes(params.delivery.secret)) invalid('delivery.secret must be "whsec_" followed by base64 of 24 to 64 random bytes.');
    const checked = await checkWebhookUrl(params.delivery.url);
    if (!checked.ok) invalid(checked.reason);
    const url = checked.url.toString();
    const id = await subscriptionId(tenant.userId, url, name, params.arguments);
    const hub = eventHubFor(tenant);
    // The endpoint must prove it wants the events before anything is sent
    // (spec: endpoint verification). Done on every subscribe, renewals too,
    // because a renewal may carry a new secret.
    const verified = await verifyEndpoint(url, params.delivery.secret);
    if (!verified.ok) {
      throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The webhook endpoint did not confirm the subscription (it must echo the verification challenge).", {
        reason: verified.error,
      });
    }
    const ttl = params.ttlMs === null || params.ttlMs === undefined ? DEFAULT_TTL_MS : params.ttlMs;
    const saved = await hub.upsert(tenant.orgId, { id, userId: tenant.userId, url, name, secret: params.delivery.secret, ttlMs: ttl });
    if (!saved.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, "The company already has the most webhook subscriptions allowed (50).");
    const now = await forTenant(tenant, (db) => latestSeq(db, tenant.orgId), { readOnly: true }).catch(() => 0n);
    return {
      resultType: "complete",
      id,
      refreshBefore: new Date(saved.subscription.refreshBefore).toISOString(),
      cursor: encodeCursor(now),
      // Delivery starts from now: a cursor from the past is not replayed.
      truncated: params.cursor !== undefined && params.cursor !== null,
      deliveryStatus: deliveryStatus(saved.subscription),
    };
  });

  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams, result: Ack }, async (params) => {
    const name = requireEvent(params.name);
    const shape = checkWebhookUrlShape(params.delivery.url);
    const url = shape.ok ? shape.url.toString() : params.delivery.url;
    const id = await subscriptionId(tenant.userId, url, name, params.arguments);
    // Only the caller's own; another user's, another company's and an unknown
    // one all end the same way: nothing to remove.
    await eventHubFor(tenant).removeFor(tenant.orgId, tenant.userId, id);
    return {};
  });
}
