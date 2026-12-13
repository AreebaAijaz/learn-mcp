import { DurableObject, env } from "cloudflare:workers";
import { companyObjectName } from "./tenant";
import type { PlanId } from "./plans";

/**
 * UsageMeter (step 20): ONE Durable Object per COMPANY, named "org:<orgId>"
 * by the step 7 tenant helper companyObjectName(), from the verified company
 * ID only, never from tool input.
 *
 * It counts the company's usage units for each calendar month (UTC) and
 * decides, at the start of EVERY tool call (src/guard.ts), whether the call
 * fits in the company's plan. Why here, and not in KV or Neon:
 *   - KV can be a minute stale in another location: two calls could both see
 *     "499 of 500" and both pass.
 *   - A count in Neon needs a locking transaction on every call, from every
 *     copy of the Worker.
 *   - A Durable Object runs one request at a time and its synchronous storage
 *     can't interleave, so "check, then add" is exact: twenty calls at once
 *     with five units left let exactly five through.
 * Being per company, one company's usage can never count against another's.
 *
 * What it stores (SQLite-backed storage, synchronous KV API, never memory):
 *   "owner"          the company it belongs to, checked on every call
 *   "plan"           a COPY of the company's plan and limit, with when it was
 *                    read. Neon (company_plans) is the source of truth: the
 *                    Stripe webhook pushes every change here at once, and a
 *                    copy older than PLAN_TTL_MS is read again from Neon.
 *   "used:<YYYY-MM>" the units used in that month
 */

/** A copy of the plan older than this is read again from Neon. */
export const PLAN_TTL_MS = 60_000;
/** Months of counts kept (older ones are deleted as new months start). */
const MONTHS_KEPT = 3;

export interface PlanLimit {
  planId: PlanId;
  monthlyUnits: number;
}

interface StoredPlan extends PlanLimit {
  readAt: number;
}

export type TakeResult =
  | { ok: true; planId: PlanId; used: number; limit: number }
  /** The month's limit would be passed: nothing was counted. */
  | { ok: false; reason: "limit"; planId: PlanId; used: number; limit: number }
  /** No fresh copy of the plan: read it from Neon and call again with `plan`. */
  | { ok: false; reason: "plan_unknown" };

export interface UsageView {
  used: number;
  plan: PlanLimit | null;
}

export class UsageMeter extends DurableObject<Env> {
  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  /** Defence in depth, as in EventHub: the object's name and recorded owner must match the caller's company. */
  private assertCompany(orgId: string): void {
    const expected = companyObjectName({ orgId });
    const name = this.ctx.id.name;
    if (name !== undefined && name !== expected) throw new Error("UsageMeter called for a different company than its name.");
    const recorded = this.kv.get<string>("owner");
    if (recorded === undefined) this.kv.put("owner", expected);
    else if (recorded !== expected) throw new Error("UsageMeter called for a different company than its owner.");
  }

  /** The plan copy, or null if there is none or it is older than PLAN_TTL_MS. */
  private freshPlan(now: number): StoredPlan | null {
    const plan = this.kv.get<StoredPlan>("plan");
    return plan && now - plan.readAt < PLAN_TTL_MS ? plan : null;
  }

  /**
   * Checks the month's limit and, if the call fits, counts `units`.
   *   - units > 0: allowed only if used + units <= limit;
   *   - units = 0: a check only, allowed while used < limit (a tool that takes
   *     its own units later, such as a report after its confirmation).
   * `plan` is passed when the Worker has just read it from Neon.
   */
  take(orgId: string, input: { units: number; month: string; plan?: PlanLimit; now?: number }): TakeResult {
    this.assertCompany(orgId);
    if (!Number.isInteger(input.units) || input.units < 0) throw new Error("units must be a whole number, 0 or more.");
    const now = input.now ?? Date.now();
    if (input.plan) this.kv.put("plan", { ...input.plan, readAt: now } satisfies StoredPlan);
    const plan = this.freshPlan(now);
    if (!plan) return { ok: false, reason: "plan_unknown" };
    const key = `used:${input.month}`;
    const used = this.kv.get<number>(key) ?? 0;
    const fits = input.units === 0 ? used < plan.monthlyUnits : used + input.units <= plan.monthlyUnits;
    if (!fits) return { ok: false, reason: "limit", planId: plan.planId, used, limit: plan.monthlyUnits };
    if (input.units > 0) {
      this.kv.put(key, used + input.units);
      this.forgetOldMonths(input.month);
    }
    return { ok: true, planId: plan.planId, used: used + input.units, limit: plan.monthlyUnits };
  }

  /** The Stripe webhook's push after a plan change in Neon: the new limit applies on the next call. */
  setPlan(orgId: string, plan: PlanLimit, now = Date.now()): void {
    this.assertCompany(orgId);
    this.kv.put("plan", { ...plan, readAt: now } satisfies StoredPlan);
  }

  /** The month's usage and the plan copy (fresh or not), for get_my_plan. Counts nothing. */
  peek(orgId: string, month: string): UsageView {
    this.assertCompany(orgId);
    const plan = this.kv.get<StoredPlan>("plan");
    return { used: this.kv.get<number>(`used:${month}`) ?? 0, plan: plan ? { planId: plan.planId, monthlyUnits: plan.monthlyUnits } : null };
  }

  /** Deletes counts for months older than the last MONTHS_KEPT. */
  private forgetOldMonths(month: string): void {
    const keep = new Set(lastMonths(month, MONTHS_KEPT).map((m) => `used:${m}`));
    for (const [key] of this.kv.list({ prefix: "used:" })) {
      if (!keep.has(key)) this.kv.delete(key);
    }
  }
}

/** The company's meter, chosen from the VERIFIED company only (tenant helper). */
export function usageMeterFor(tenant: { orgId: string }): DurableObjectStub<UsageMeter> {
  return env.USAGE_METER.getByName(companyObjectName(tenant));
}

/** "2026-12" for a time, in UTC. */
export function monthOf(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** The first day of the next month, YYYY-MM-DD (UTC): when the count resets. */
export function resetsOn(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/** This month and the n-1 before it, as YYYY-MM. */
function lastMonths(month: string, n: number): string[] {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
}
