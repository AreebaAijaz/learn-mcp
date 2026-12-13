import { env } from "cloudflare:workers";
import type { Db } from "./db";

/**
 * Step 20: the three plans (migration 0020 holds them in public.plans, the
 * source of truth for their limits and prices).
 *
 * What a plan buys is USAGE UNITS per calendar month (UTC), counted per
 * company by the UsageMeter Durable Object (src/usage.ts):
 *   - every tool call is 1 unit, except the free ones (get_my_plan,
 *     upgrade_plan, whoami), so a company at its limit can still see its plan
 *     and upgrade;
 *   - a sales report is 1 unit per month it covers (a year-long report is 12),
 *     because it reads and totals every order in that period.
 *
 * The limits were set from the cost of a call (NOTES.md has the arithmetic):
 * each unit costs a Worker request, a Neon transaction or two through
 * Hyperdrive, a Durable Object call and, for search, a Workers AI embedding.
 */

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
/** The plans a company can buy (free needs no checkout). */
export const PAID_PLAN_IDS = ["pro", "team"] as const satisfies readonly PlanId[];
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

export interface Plan {
  planId: PlanId;
  name: string;
  monthlyUnits: number;
  priceUsdCents: number;
  rank: number;
}

export interface CompanyPlan extends Plan {
  /** Stripe's subscription status as last applied, or "none" for a company that never paid. */
  status: string;
}

/**
 * The Free plan's limit, lowered by the optional FREE_PLAN_UNITS var for a
 * live test of the usage limit (500 calls is too many to make by hand). It can
 * only LOWER the limit, never raise it, and only for the Free plan; unset or
 * invalid, public.plans decides. It is set at deploy time only: no endpoint,
 * tool or request can change it.
 */
function withFreeLimit<P extends Plan>(plan: P): P {
  if (plan.planId !== "free") return plan;
  const raw = (env as { FREE_PLAN_UNITS?: string }).FREE_PLAN_UNITS;
  if (!raw || !/^[1-9][0-9]{0,5}$/.test(raw)) return plan;
  const units = Number(raw);
  return units < plan.monthlyUnits ? { ...plan, monthlyUnits: units } : plan;
}

/** Every plan, cheapest first. Reads public.plans, which every company may read. */
export async function listPlans(db: Db): Promise<Plan[]> {
  const rows = await db.query<{ plan_id: PlanId; name: string; monthly_units: number; price_usd_cents: number; rank: number }>(
    "SELECT plan_id, name, monthly_units, price_usd_cents, rank FROM plans ORDER BY rank",
  );
  return rows.map((r) => withFreeLimit({ planId: r.plan_id, name: r.name, monthlyUnits: r.monthly_units, priceUsdCents: r.price_usd_cents, rank: r.rank }));
}

/**
 * The company's plan now. No company_plans row means the free plan. Run
 * inside forTenant() with this company set, so row-level security shows only
 * its own row.
 */
export async function readCompanyPlan(db: Db, orgId: string): Promise<CompanyPlan> {
  const rows = await db.query<{ plan_id: PlanId; name: string; monthly_units: number; price_usd_cents: number; rank: number; status: string }>(
    `SELECT p.plan_id, p.name, p.monthly_units, p.price_usd_cents, p.rank, coalesce(cp.status, 'none') AS status
       FROM (SELECT $1::text AS org_id) o
       LEFT JOIN company_plans cp ON cp.org_id = o.org_id
       JOIN plans p ON p.plan_id = coalesce(cp.plan_id, 'free')`,
    [orgId],
  );
  const r = rows[0];
  if (!r) throw new Error("The plans table has no free plan; migration 0020 has not run.");
  return withFreeLimit({ planId: r.plan_id, name: r.name, monthlyUnits: r.monthly_units, priceUsdCents: r.price_usd_cents, rank: r.rank, status: r.status });
}

/** The plan one step up, or null on the top plan. */
export function nextPlanUp(planId: PlanId): PaidPlanId | null {
  if (planId === "free") return "pro";
  if (planId === "pro") return "team";
  return null;
}

/** "$29/month", or "free". */
export function priceText(cents: number): string {
  return cents === 0 ? "free" : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}/month`;
}
