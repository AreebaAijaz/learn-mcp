import { DurableObject, env } from "cloudflare:workers";
import type { EventName } from "./events";
import { companyObjectName } from "./tenant";
import type { DeliveryError } from "./webhook";

/**
 * EventHub: ONE Durable Object per COMPANY, named "org:<orgId>" by the step 7
 * tenant helper companyObjectName(), from the verified company ID only.
 *
 * WHY PER COMPANY, NOT PER USER (NOTES.md has the full trade-off). Both events
 * are company-wide: every order and the company's monthly total. With one hub
 * per company the publisher reads ONE object to find everyone to notify, and
 * the "last threshold sent this month" is one value in one place, updated one
 * request at a time. The cost: this object holds every subscriber's entry for
 * the company, so it re-checks each subscriber's membership at delivery
 * (src/event-publisher.ts), and a user sees and changes only their own.
 *
 * What it stores (SQLite-backed storage, synchronous KV API, never memory):
 *   "owner"      the company it belongs to, checked on every call
 *   "subs"       the webhook subscriptions, by subscription ID
 *   "threshold"  the last threshold sent, per month: { "2026-12": "150000.00" }
 *
 * A subscription keeps its signing secret here (the server needs it to sign
 * each delivery). It is never returned by any method the tools use, never
 * logged, and leaves this object only inside delivery headers as a signature.
 */

/** How long a subscription lasts unless renewed (the extension's ttlMs). */
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 60 * 1000;
export const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many subscriptions per company (a quota, not a business rule). */
export const MAX_SUBSCRIPTIONS = 50;
/** Event IDs remembered per subscription, so a second publish of the same event is skipped. */
const REMEMBERED_EVENTS = 200;

export interface Subscription {
  id: string;
  /** The Better Auth user who made it (the principal). */
  userId: string;
  url: string;
  name: EventName;
  secret: string;
  createdAt: number;
  refreshBefore: number;
  lastDeliveryAt: number | null;
  lastError: DeliveryError | null;
  failedSince: number | null;
  deliveries: number;
  /** The latest event IDs delivered to it (deduplication). */
  delivered: string[];
}

/** What tools and the extension may see: everything but the secret and the dedupe list. */
export type SubscriptionView = Omit<Subscription, "secret" | "delivered">;

export type UpsertResult =
  | { ok: true; created: boolean; subscription: SubscriptionView }
  | { ok: false; reason: "too_many" };

function view(s: Subscription): SubscriptionView {
  const { secret: _secret, delivered: _delivered, ...rest } = s;
  return rest;
}

export class EventHub extends DurableObject<Env> {
  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  /** Defence in depth, as in UserState: the object's name and recorded owner must match the caller's company. */
  private assertCompany(orgId: string): void {
    const expected = companyObjectName({ orgId });
    const name = this.ctx.id.name;
    if (name !== undefined && name !== expected) throw new Error("EventHub called for a different company than its name.");
    const recorded = this.kv.get<string>("owner");
    if (recorded === undefined) this.kv.put("owner", expected);
    else if (recorded !== expected) throw new Error("EventHub called for a different company than its owner.");
  }

  /** Live subscriptions only: an expired one is removed as it is read. */
  private subs(now = Date.now()): Record<string, Subscription> {
    const all = this.kv.get<Record<string, Subscription>>("subs") ?? {};
    let changed = false;
    for (const [id, s] of Object.entries(all)) {
      if (s.refreshBefore <= now) {
        delete all[id];
        changed = true;
      }
    }
    if (changed) this.kv.put("subs", all);
    return all;
  }

  /**
   * Creates a subscription, or renews the same one (same id = same user, URL
   * and event): the TTL restarts and the secret is replaced if a new one is given.
   */
  upsert(orgId: string, input: { id: string; userId: string; url: string; name: EventName; secret: string; ttlMs: number }): UpsertResult {
    this.assertCompany(orgId);
    const now = Date.now();
    const all = this.subs(now);
    const ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, input.ttlMs));
    const existing = all[input.id];
    if (existing && existing.userId !== input.userId) throw new Error("Subscription ID collision across users.");
    if (!existing && Object.keys(all).length >= MAX_SUBSCRIPTIONS) return { ok: false, reason: "too_many" };
    const s: Subscription = existing
      ? { ...existing, secret: input.secret, refreshBefore: now + ttl }
      : { id: input.id, userId: input.userId, url: input.url, name: input.name, secret: input.secret, createdAt: now, refreshBefore: now + ttl, lastDeliveryAt: null, lastError: null, failedSince: null, deliveries: 0, delivered: [] };
    all[s.id] = s;
    this.kv.put("subs", all);
    return { ok: true, created: !existing, subscription: view(s) };
  }

  /** Renews an existing subscription without changing its secret. null if it isn't this user's. */
  renew(orgId: string, userId: string, id: string, ttlMs: number): SubscriptionView | null {
    this.assertCompany(orgId);
    const all = this.subs();
    const s = all[id];
    if (!s || s.userId !== userId) return null;
    s.refreshBefore = Date.now() + Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs));
    this.kv.put("subs", all);
    return view(s);
  }

  /** The caller's own subscriptions. */
  listFor(orgId: string, userId: string): SubscriptionView[] {
    this.assertCompany(orgId);
    return Object.values(this.subs())
      .filter((s) => s.userId === userId)
      .map(view);
  }

  /** One of the caller's own subscriptions, or null (another user's or unknown look the same). */
  getFor(orgId: string, userId: string, id: string): SubscriptionView | null {
    this.assertCompany(orgId);
    const s = this.subs()[id];
    return s && s.userId === userId ? view(s) : null;
  }

  /** Removes one of the caller's own subscriptions. False if there was none. */
  removeFor(orgId: string, userId: string, id: string): boolean {
    this.assertCompany(orgId);
    const all = this.subs();
    if (!all[id] || all[id]!.userId !== userId) return false;
    delete all[id];
    this.kv.put("subs", all);
    return true;
  }

  // --- For the publisher only (it holds no tool input) --------------------------

  /** Every live subscription to `name`, WITH its secret, for signing. */
  subscribersOf(orgId: string, name: EventName): Subscription[] {
    this.assertCompany(orgId);
    return Object.values(this.subs()).filter((s) => s.name === name);
  }

  /** One live subscription with its secret (a redelivery). */
  subscription(orgId: string, id: string): Subscription | null {
    this.assertCompany(orgId);
    return this.subs()[id] ?? null;
  }

  /** Drops a subscription whose user is no longer allowed to receive events. */
  drop(orgId: string, id: string): void {
    this.assertCompany(orgId);
    const all = this.subs();
    if (all[id]) {
      delete all[id];
      this.kv.put("subs", all);
    }
  }

  /** Was this event already delivered to this subscription? (A second publish of the same event.) */
  alreadyDelivered(orgId: string, id: string, eventId: string): boolean {
    this.assertCompany(orgId);
    return this.subs()[id]?.delivered.includes(eventId) ?? false;
  }

  /** Records the outcome of one delivery attempt. */
  record(orgId: string, id: string, eventId: string, outcome: { ok: true } | { ok: false; error: DeliveryError }): void {
    this.assertCompany(orgId);
    const all = this.subs();
    const s = all[id];
    if (!s) return;
    const now = Date.now();
    if (outcome.ok) {
      s.lastDeliveryAt = now;
      s.lastError = null;
      s.failedSince = null;
      s.deliveries += 1;
      if (!s.delivered.includes(eventId)) s.delivered = [...s.delivered, eventId].slice(-REMEMBERED_EVENTS);
    } else {
      s.lastError = outcome.error;
      s.failedSince ??= now;
    }
    this.kv.put("subs", all);
  }

  /**
   * sales.threshold_reached once per month and threshold: true (and recorded)
   * only if no threshold at or above this one was already sent this month.
   * One request at a time, no await: two publishers can't both get true.
   */
  claimThreshold(orgId: string, month: string, threshold: string): boolean {
    this.assertCompany(orgId);
    const sent = this.kv.get<Record<string, string>>("threshold") ?? {};
    const last = sent[month];
    if (last !== undefined && Number(last) >= Number(threshold)) return false;
    sent[month] = threshold;
    // Keep the last 24 months only.
    const months = Object.keys(sent).sort().slice(-24);
    this.kv.put("threshold", Object.fromEntries(months.map((m) => [m, sent[m]!])));
    return true;
  }

  /** The last threshold sent for a month, or null. */
  lastThreshold(orgId: string, month: string): string | null {
    this.assertCompany(orgId);
    return (this.kv.get<Record<string, string>>("threshold") ?? {})[month] ?? null;
  }
}

/** The company's EventHub. The name comes ONLY from the verified company ID. */
export function eventHubFor(tenant: { orgId: string }): DurableObjectStub<EventHub> {
  return env.EVENT_HUB.getByName(companyObjectName(tenant));
}

/** A subscription ID: "sub_" + 20 capitals and digits from a hash of (user, URL, event, arguments). */
export async function subscriptionId(userId: string, url: string, name: EventName, args: Record<string, unknown> = {}): Promise<string> {
  const canonical = JSON.stringify([userId, url, name, Object.fromEntries(Object.entries(args).sort())]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  for (let i = 0; i < 20; i++) out += alphabet[digest[i]! & 31];
  return `sub_${out}`;
}
