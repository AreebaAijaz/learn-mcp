import { env } from "cloudflare:workers";
import { stripeSignature } from "../../src/stripe";
import { companyObjectName } from "../../src/tenant";
import type { PlanId } from "../../src/plans";
import { asOwnerFor } from "./owner";

/** Each plan's monthly units, as migration 0020 seeds them. */
export const PLAN_UNITS: Record<PlanId, number> = { free: 500, pro: 5000, team: 25000 };

/** The company's UsageMeter, reached the way the Worker does (by its tenant name). */
export const meterOf = (orgId: string) => env.USAGE_METER.getByName(companyObjectName({ orgId }));

/**
 * Puts a company on a plan as a test FIXTURE (as the owner, with the company
 * set), and gives its meter the same plan, the way the webhook does after a
 * real change. The billing tests change plans only through signed webhooks;
 * this is for the older test files whose reports would otherwise ask the free
 * plan's cost confirmation (a 12-month report is 2.4% of the free plan).
 */
export async function putOnPlan(orgId: string, plan: PlanId): Promise<void> {
  await asOwnerFor(orgId, (q) =>
    q(
      `INSERT INTO company_plans (org_id, plan_id, status, last_event_created) VALUES ($1, $2, 'active', 0)
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active'`,
      [orgId, plan],
    ),
  );
  await meterOf(orgId).setPlan(orgId, { planId: plan, monthlyUnits: PLAN_UNITS[plan] });
}

/** A Stripe-Signature header for `payload`, signed with the test webhook secret, as Stripe would. */
export async function signedHeader(payload: string, at = Math.floor(Date.now() / 1000), secret = env.STRIPE_WEBHOOK_SECRET!): Promise<string> {
  return `t=${at},v1=${await stripeSignature(secret, at, payload)}`;
}
