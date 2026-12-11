import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * UserState: ONE Durable Object per signed-in user in one company, named
 * "org:<orgId>:user:<userId>" by the step 7 tenant helper.
 *
 * Why a Durable Object (and not the Worker, KV or Neon):
 *   - The /mcp handler is stateless (createMcpHandler builds a fresh server for
 *     every request), and any copy of the Worker may answer the next call, so
 *     nothing can stay in the Worker's memory (book lesson 17.4).
 *   - KV can be a minute out of date in other locations: two calls could both
 *     read "19 writes" and both pass a limit of 20.
 *   - Neon is for business records. A half-built draft and a call counter are
 *     short-lived, per-user scratch state.
 * Every request for one name reaches the same object, and the object runs one
 * request at a time with the synchronous storage API below, so a read-then-
 * write on its storage can't interleave with another call's: the count is exact.
 *
 * This is APPLICATION state behind a verified user, not an MCP session. The
 * old McpAgent pattern kept one Durable Object per MCP session; this server
 * keeps none, so any client can call any copy at any time.
 *
 * What it stores (SQLite-backed storage, through the synchronous KV API):
 *   "owner"   the company and user it belongs to, checked on every call
 *   "draft"   the draft order the user is building (or nothing)
 *   "writes"  the times of this user's write-tool calls in the last minute
 * Memory (class fields) is never used for state: an idle object is evicted,
 * and only its storage survives.
 */

/** At most this many write-tool calls per user... */
export const WRITE_LIMIT = 20;
/** ...in any rolling window of this length. */
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A submit holds the draft for at most this long, so a crashed submit can't lock it forever. */
export const SUBMIT_LOCK_MS = 60_000;
/** The most lines a draft may hold. */
export const MAX_DRAFT_LINES = 50;
export const MAX_QUANTITY = 10_000;

/** Who the object belongs to: only the two IDs from the verified token. */
export type Owner = Pick<TenantContext, "orgId" | "userId">;

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  /** A random ID, new for each draft. Stored with the order, so a retried submit can't save it twice. */
  draftId: string;
  /** Goes up on every change, so a confirmation for an older version is refused. */
  version: number;
  customer: string | null;
  /** YYYY-MM-DD, or null for "the day it is submitted". */
  orderDate: string | null;
  lines: DraftLine[];
  createdAt: number;
  updatedAt: number;
  /** Set while submit_draft is saving it; changes are refused until then. */
  submitLockUntil?: number;
}

export interface DraftChange {
  customer?: string;
  orderDate?: string;
  /** Sets each product's quantity; 0 removes the product from the draft. */
  items?: DraftLine[];
}

export type RateDecision =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterSeconds: number; limit: number; windowSeconds: number };

export type DraftResult = { ok: true; draft: Draft } | { ok: false; reason: "locked" | "too_many_lines" };

export type BeginSubmitResult =
  | { ok: true; draft: Draft }
  | { ok: false; reason: "no_draft" | "changed" | "locked" };

/** Product names match case-insensitively, the way create_order looks them up. */
const sameProduct = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class UserState extends DurableObject<Env> {
  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  /**
   * Defence in depth: the Worker only ever reaches this object through
   * userStateFor(tenant), so the name already matches. Still, the object
   * checks every call against its own name and against the owner it recorded
   * on first use, so a wiring mistake can't hand one user's draft to another.
   */
  private assertOwner(owner: Owner): void {
    const expected = tenantObjectName(owner);
    const name = this.ctx.id.name;
    if (name !== undefined && name !== expected) throw new Error("UserState called for a different user than its name.");
    const recorded = this.kv.get<string>("owner");
    if (recorded === undefined) this.kv.put("owner", expected);
    else if (recorded !== expected) throw new Error("UserState called for a different user than its owner.");
  }

  // --- Rate limit -----------------------------------------------------------

  /**
   * Takes one write from the user's allowance, or refuses. A sliding window:
   * the times of the last minute's writes are kept, and a new write is allowed
   * only while fewer than WRITE_LIMIT remain. No await between the read and
   * the write, so simultaneous calls are counted one at a time, exactly.
   */
  takeWrite(owner: Owner): RateDecision {
    this.assertOwner(owner);
    const now = Date.now();
    const recent = (this.kv.get<number[]>("writes") ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      this.kv.put("writes", recent);
      // The oldest write in the window is the next to expire.
      const retryAfterMs = recent[0]! + WRITE_WINDOW_MS - now;
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)), limit: WRITE_LIMIT, windowSeconds: WRITE_WINDOW_MS / 1000 };
    }
    recent.push(now);
    this.kv.put("writes", recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  // --- Step 16: used confirmations ------------------------------------------

  /**
   * True if this user already used `code` for an action that succeeded. A
   * sealed confirmation is valid for 10 minutes; recording it once used means
   * a copy can't be replayed inside that window. Expired entries are dropped
   * on every call, so the record stays small.
   */
  confirmationUsed(owner: Owner, code: string): boolean {
    this.assertOwner(owner);
    return code in this.liveConfirmations();
  }

  /** Records `code` as used until its own expiry (seconds since the epoch). */
  markConfirmationUsed(owner: Owner, code: string, expiresAtSeconds: number): void {
    this.assertOwner(owner);
    const live = this.liveConfirmations();
    live[code] = expiresAtSeconds;
    this.kv.put("used-confirmations", live);
  }

  private liveConfirmations(): Record<string, number> {
    const now = Math.floor(Date.now() / 1000);
    const all = this.kv.get<Record<string, number>>("used-confirmations") ?? {};
    return Object.fromEntries(Object.entries(all).filter(([, exp]) => exp > now));
  }

  // --- Draft order ----------------------------------------------------------

  getDraft(owner: Owner): Draft | null {
    this.assertOwner(owner);
    return this.kv.get<Draft>("draft") ?? null;
  }

  /** Adds to (or starts) the draft. All storage work happens before the one await. */
  async addToDraft(owner: Owner, change: DraftChange): Promise<DraftResult> {
    this.assertOwner(owner);
    const now = Date.now();
    const current = this.kv.get<Draft>("draft");
    if (current?.submitLockUntil && current.submitLockUntil > now) return { ok: false, reason: "locked" };

    const draft: Draft = current
      ? { ...current, lines: [...current.lines] }
      : { draftId: crypto.randomUUID(), version: 0, customer: null, orderDate: null, lines: [], createdAt: now, updatedAt: now };
    delete draft.submitLockUntil;
    if (change.customer !== undefined) draft.customer = change.customer;
    if (change.orderDate !== undefined) draft.orderDate = change.orderDate;
    for (const item of change.items ?? []) {
      const at = draft.lines.findIndex((l) => sameProduct(l.product, item.product));
      if (item.quantity === 0) {
        if (at >= 0) draft.lines.splice(at, 1);
      } else if (at >= 0) {
        draft.lines[at] = { product: draft.lines[at]!.product, quantity: item.quantity };
      } else {
        draft.lines.push({ product: item.product, quantity: item.quantity });
      }
    }
    if (draft.lines.length > MAX_DRAFT_LINES) return { ok: false, reason: "too_many_lines" };
    draft.version += 1;
    draft.updatedAt = now;
    this.kv.put("draft", draft);
    await this.scheduleCleanup(draft);
    return { ok: true, draft };
  }

  /**
   * Clears the draft. With `expected`, only if it is still that draft at that
   * version, so a confirmation given for one draft can't clear a newer one.
   */
  async clearDraft(owner: Owner, expected?: { draftId: string; version: number }): Promise<{ cleared: boolean }> {
    this.assertOwner(owner);
    const draft = this.kv.get<Draft>("draft");
    if (!draft) return { cleared: false };
    if (expected && (draft.draftId !== expected.draftId || draft.version !== expected.version)) return { cleared: false };
    if (draft.submitLockUntil && draft.submitLockUntil > Date.now()) return { cleared: false };
    this.kv.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return { cleared: true };
  }

  /**
   * Step 1 of submit_draft: hold the draft (at the version the user confirmed)
   * while the order is saved in Neon, so nothing changes it halfway.
   */
  beginSubmit(owner: Owner, draftId: string, version: number): BeginSubmitResult {
    this.assertOwner(owner);
    const now = Date.now();
    const draft = this.kv.get<Draft>("draft");
    if (!draft) return { ok: false, reason: "no_draft" };
    if (draft.draftId !== draftId || draft.version !== version) return { ok: false, reason: "changed" };
    if (draft.submitLockUntil && draft.submitLockUntil > now) return { ok: false, reason: "locked" };
    const locked = { ...draft, submitLockUntil: now + SUBMIT_LOCK_MS };
    this.kv.put("draft", locked);
    return { ok: true, draft: locked };
  }

  /** Step 2a: the order is saved, so the draft goes. Called ONLY after Neon committed. */
  async finishSubmit(owner: Owner, draftId: string): Promise<void> {
    this.assertOwner(owner);
    const draft = this.kv.get<Draft>("draft");
    if (draft?.draftId === draftId) {
      this.kv.delete("draft");
      await this.ctx.storage.deleteAlarm();
    }
  }

  /** Step 2b: the save failed, so the draft is released for the user to fix and retry. */
  abortSubmit(owner: Owner, draftId: string): void {
    this.assertOwner(owner);
    const draft = this.kv.get<Draft>("draft");
    if (draft?.draftId === draftId) {
      delete draft.submitLockUntil;
      this.kv.put("draft", draft);
    }
  }

  // --- Clean-up -------------------------------------------------------------

  /** One alarm per object: 24 hours after the draft was last touched. */
  private async scheduleCleanup(draft: Draft): Promise<void> {
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  /**
   * Runs when the alarm fires, even if no request has arrived for a day (the
   * runtime wakes the object for it, then lets it sleep again). Clears a draft
   * untouched for DRAFT_TTL_MS; a draft touched since is re-scheduled instead.
   * No person is behind it: it runs as service:draft-cleanup (step 16) and
   * touches only this one user's object.
   */
  override async alarm(): Promise<void> {
    const draft = this.kv.get<Draft>("draft");
    // Drop write times older than the window (recent ones still count).
    const now = Date.now();
    const recent = (this.kv.get<number[]>("writes") ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length === 0) this.kv.delete("writes");
    else this.kv.put("writes", recent);
    if (!draft) return;
    if (now - draft.updatedAt >= DRAFT_TTL_MS) {
      this.kv.delete("draft");
      return;
    }
    await this.scheduleCleanup(draft);
  }
}

/**
 * The signed-in user's UserState. The name comes ONLY from the tenant context,
 * which index.ts built from the verified token (user and company) and the
 * membership table; no tool argument can reach it. getByName always leads to
 * the same object for the same name, whichever copy of the Worker asks.
 */
export function userStateFor(tenant: Owner): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}

/** Just the two IDs, so nothing else from the tenant context is sent to the object. */
export function ownerOf(tenant: Owner): Owner {
  return { orgId: tenant.orgId, userId: tenant.userId };
}
