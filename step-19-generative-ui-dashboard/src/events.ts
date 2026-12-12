import { z } from "zod";
import type { Db } from "./db";
import { MONEY } from "./sales";

// THE EVENTS THIS SERVER EMITS (step 15), for the MCP Events extension
// (io.modelcontextprotocol/events, src/events-extension.ts) and for the plain
// list_recent_events tool that clients without the extension use.
//
// DESIGN RULES for every payload (book lesson 17.7):
//   - small and actionable: IDs and a few numbers, so a client (or the model)
//     fetches anything more through the normal tools, with their checks;
//   - NO personal data: never an address, city, phone, email, notes or a
//     person's user ID. The customer's NAME is the one piece of text from the
//     records, because it is what makes "a new order" useful to a manager;
//   - every event carries its company (orgId, the tenant envelope) and a
//     unique event ID (eventId), so a client that receives it twice drops the
//     copy, and delivery can check the company against each subscription.
//
// HOW AN EVENT IS BORN: createOrder() calls recordOrderEvents() INSIDE the
// order's transaction, which writes the event to public.event_outbox
// (db/migrations/0018). A rolled-back order therefore never has an event.
// After the commit, the caller asks the publisher (src/event-publisher.ts,
// a queue consumer) to deliver whatever is unpublished for the company.

/** The event names, as the extension and list_recent_events show them. */
export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/**
 * The delivery modes this server really implements. Push (events/stream)
 * needs a long-lived stream per subscription, which this stateless Worker
 * (createMcpHandler, a fresh server per request) does not hold, so it is NOT
 * advertised; poll and webhook are.
 */
export const DELIVERY_MODES = ["poll", "webhook"] as const;

/** Amounts are text with two decimals, the way every tool returns money. */
const Money = z.string().regex(/^\d{1,14}\.\d{2}$/);
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const OrgId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * order.created: a sales order was saved (create_order, submit_draft, the
 * order form or a bulk import row). Carries the order number, the customer's
 * name, the date, the total and how many lines it has. get_sales_summary or
 * list_orders give the rest.
 */
export const OrderCreatedData = z
  .object({
    orgId: OrgId.describe("The company the order belongs to (tenant envelope)."),
    order_id: z.string().regex(/^SO-\d{1,18}$/).describe("The order number, e.g. SO-1043."),
    order_date: z.iso.date().describe("The order's date, YYYY-MM-DD."),
    customer: z.string().min(1).max(200).describe("The customer's name only: no address, city, phone or email."),
    total: Money.describe("The order total, two decimals."),
    currency: z.literal("PKR"),
    line_count: z.number().int().min(1).describe("How many product lines the order has."),
  })
  .strict();
export type OrderCreatedData = z.infer<typeof OrderCreatedData>;

/**
 * sales.threshold_reached: an order took the company's sales for a calendar
 * month to or past the monthly threshold an admin set. Sent at most once per
 * company, month and threshold value (a dedupe key in the outbox, and the
 * last threshold sent per month in the company's EventHub Durable Object).
 */
export const ThresholdReachedData = z
  .object({
    orgId: OrgId.describe("The company (tenant envelope)."),
    month: Month.describe("The calendar month, YYYY-MM."),
    total: Money.describe("The month's sales total right after the order that crossed the threshold."),
    threshold: Money.describe("The monthly threshold the company's admin set."),
    currency: z.literal("PKR"),
    order_id: z.string().regex(/^SO-\d{1,18}$/).describe("The order that crossed the threshold."),
  })
  .strict();
export type ThresholdReachedData = z.infer<typeof ThresholdReachedData>;

export const PAYLOAD_SCHEMAS = {
  "order.created": OrderCreatedData,
  "sales.threshold_reached": ThresholdReachedData,
} as const satisfies Record<EventName, z.ZodType>;

/** The descriptor events/list returns for each event (extension spec: EventDefinition). */
export const EVENT_DEFINITIONS = [
  {
    name: "order.created",
    title: "New sales order",
    description:
      "A sales order was saved for the company: its order number, date, customer name, total and number of lines. No address, phone, email or other personal data.",
  },
  {
    name: "sales.threshold_reached",
    title: "Monthly sales threshold reached",
    description:
      "The company's sales for a calendar month reached the monthly threshold a company admin set. Sent once per month for each threshold value.",
  },
] as const satisfies ReadonlyArray<{ name: EventName; title: string; description: string }>;

/** No subscription arguments: every event is for the caller's whole company. */
export const NO_ARGUMENTS_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;

export function isEventName(name: unknown): name is EventName {
  return typeof name === "string" && (EVENT_NAMES as readonly string[]).includes(name);
}

/** Crockford base32, the alphabet the server's other short codes use. */
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A short plain random code: `length` capitals and digits. */
export function randomCode(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += BASE32[b & 31];
  return out;
}

/** A new event ID: "evt_" + 20 capitals and digits (100 random bits). */
export function newEventId(): string {
  return `evt_${randomCode(20)}`;
}

/** One event as it is stored and delivered. */
export interface StoredEvent {
  seq: string;
  event_id: string;
  type: EventName;
  payload: Record<string, unknown>;
  created_at: string;
  published_at: string | null;
}

/** The extension's EventOccurrence (spec: eventId, name, timestamp, data, cursor). */
export interface EventOccurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string | null;
}

/** Cursors are opaque to clients: "c" + the outbox sequence in base 36. */
export function encodeCursor(seq: string | number | bigint): string {
  return `c${BigInt(seq).toString(36)}`;
}

/** The sequence behind a cursor, or null if it isn't one of ours. */
export function decodeCursor(cursor: string): bigint | null {
  const m = /^c([0-9a-z]{1,13})$/.exec(cursor);
  if (!m) return null;
  let n = 0n;
  for (const ch of m[1]!) n = n * 36n + BigInt(parseInt(ch, 36));
  return n;
}

export function toOccurrence(e: StoredEvent): EventOccurrence {
  return { eventId: e.event_id, name: e.type, timestamp: e.created_at, data: e.payload, cursor: encodeCursor(e.seq) };
}

const EVENT_COLUMNS = `seq::text AS seq, event_id, type, payload,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published_at`;

/** Writes one event to the outbox. Must run inside the caller's transaction. Returns false if its dedupe key was already used. */
export async function insertEvent(db: Db, orgId: string, type: EventName, payload: Record<string, unknown>, dedupeKey: string | null = null): Promise<boolean> {
  // Checked against the schema before it is stored, so a payload can never
  // carry a field (such as a city or an email) the schema doesn't list.
  const data = PAYLOAD_SCHEMAS[type].parse(payload);
  const rows = await db.query(
    `INSERT INTO event_outbox (org_id, event_id, type, payload, dedupe_key)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (org_id, dedupe_key) DO NOTHING
     RETURNING event_id`,
    [orgId, newEventId(), type, JSON.stringify(data), dedupeKey],
  );
  return rows.length === 1;
}

export interface OrderForEvents {
  order_id: string;
  order_date: string;
  customer: string;
  total: string;
  lines: unknown[];
}

/**
 * Writes order.created for a saved order and, if this order took the month
 * past the company's threshold, sales.threshold_reached. Called by
 * createOrder() inside the order's transaction, so the events commit or roll
 * back WITH the order. Orders of one company are written one at a time (the
 * order counter row stays locked until COMMIT), so "before this order" and
 * "after this order" are exact; the dedupe key catches anything else.
 */
export async function recordOrderEvents(db: Db, orgId: string, order: OrderForEvents): Promise<{ thresholdReached: boolean }> {
  await insertEvent(db, orgId, "order.created", {
    orgId,
    order_id: order.order_id,
    order_date: order.order_date,
    customer: order.customer,
    total: order.total,
    currency: "PKR",
    line_count: order.lines.length,
  });

  const month = order.order_date.slice(0, 7);
  const [check] = await db.query<{ threshold: string | null; total: string; crossed: boolean | null }>(
    `WITH s AS (
       SELECT monthly_sales_threshold AS thr FROM company_settings WHERE org_id = $1
     ), m AS (
       SELECT coalesce(sum(i.quantity * i.unit_price), 0) AS total
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')
     )
     SELECT ${MONEY("s.thr")} AS threshold, ${MONEY("m.total")} AS total,
            (m.total >= s.thr AND m.total - $3::numeric < s.thr) AS crossed
       FROM m LEFT JOIN s ON true`,
    [orgId, `${month}-01`, order.total],
  );
  if (!check || !check.crossed || check.threshold === null) return { thresholdReached: false };
  const inserted = await insertEvent(
    db,
    orgId,
    "sales.threshold_reached",
    { orgId, month, total: check.total, threshold: check.threshold, currency: "PKR", order_id: order.order_id },
    `threshold:${month}:${check.threshold}`,
  );
  return { thresholdReached: inserted };
}

/** The company's events after a sequence, oldest first (events/poll). Runs as the caller's company. */
export async function eventsAfter(db: Db, orgId: string, type: EventName, after: bigint, limit: number, notBefore?: Date): Promise<StoredEvent[]> {
  return db.query<StoredEvent>(
    `SELECT ${EVENT_COLUMNS} FROM event_outbox
      WHERE org_id = $1 AND type = $2 AND seq > $3::bigint
        AND ($5::timestamptz IS NULL OR created_at >= $5::timestamptz)
      ORDER BY seq
      LIMIT $4`,
    [orgId, type, after.toString(), limit, notBefore?.toISOString() ?? null],
  );
}

/** The company's latest sequence ("now", for a poll that starts from now). */
export async function latestSeq(db: Db, orgId: string): Promise<bigint> {
  const [row] = await db.query<{ seq: string | null }>(`SELECT max(seq)::text AS seq FROM event_outbox WHERE org_id = $1`, [orgId]);
  return BigInt(row?.seq ?? "0");
}

/** The company's newest events, newest first (list_recent_events). */
export async function recentEvents(db: Db, orgId: string, limit: number, type?: EventName): Promise<StoredEvent[]> {
  return db.query<StoredEvent>(
    `SELECT ${EVENT_COLUMNS} FROM event_outbox
      WHERE org_id = $1 AND ($3::text IS NULL OR type = $3)
      ORDER BY seq DESC
      LIMIT $2`,
    [orgId, limit, type ?? null],
  );
}

/** One event by ID, in the caller's company (a redelivery reads it back). */
export async function eventById(db: Db, orgId: string, eventId: string): Promise<StoredEvent | null> {
  const [row] = await db.query<StoredEvent>(`SELECT ${EVENT_COLUMNS} FROM event_outbox WHERE org_id = $1 AND event_id = $2`, [orgId, eventId]);
  return row ?? null;
}

/** Up to `limit` events not yet published, oldest first (the publisher). */
export async function unpublishedEvents(db: Db, orgId: string, limit: number): Promise<StoredEvent[]> {
  return db.query<StoredEvent>(
    `SELECT ${EVENT_COLUMNS} FROM event_outbox WHERE org_id = $1 AND published_at IS NULL ORDER BY seq LIMIT $2`,
    [orgId, limit],
  );
}

/** Are there events older than `olderThanMs` still waiting to be published? (A send that failed after a commit.) */
export async function hasStaleUnpublished(db: Db, orgId: string, olderThanMs: number): Promise<boolean> {
  const [row] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM event_outbox
      WHERE org_id = $1 AND published_at IS NULL AND created_at < now() - ($2::int * interval '1 millisecond')`,
    [orgId, olderThanMs],
  );
  return (row?.n ?? 0) > 0;
}

/** Marks an event published. Only the first call changes anything (a retried message is harmless). */
export async function markPublished(db: Db, orgId: string, eventId: string): Promise<void> {
  await db.query(`UPDATE event_outbox SET published_at = now() WHERE org_id = $1 AND event_id = $2 AND published_at IS NULL`, [orgId, eventId]);
}

/** The month's total so far and the company's monthly threshold (set_monthly_sales_threshold shows both). */
export async function monthStatus(db: Db, orgId: string, month: string): Promise<{ total: string; threshold: string | null }> {
  const [row] = await db.query<{ total: string; threshold: string | null }>(
    `SELECT ${MONEY("coalesce((SELECT sum(i.quantity * i.unit_price) FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')), 0)")} AS total,
            ${MONEY("(SELECT monthly_sales_threshold FROM company_settings WHERE org_id = $1)")} AS threshold`,
    [orgId, `${month}-01`],
  );
  return { total: row!.total, threshold: row!.threshold };
}

/** Sets the company's monthly threshold (admin checked by the caller). */
export async function setMonthlyThreshold(db: Db, orgId: string, userId: string, threshold: number): Promise<void> {
  await db.query(
    `INSERT INTO company_settings AS s (org_id, monthly_sales_threshold, updated_by)
     VALUES ($1, $2::numeric, $3)
     ON CONFLICT (org_id) DO UPDATE SET monthly_sales_threshold = $2::numeric, updated_by = $3, updated_at = now()`,
    [orgId, threshold.toFixed(2), userId],
  );
}
