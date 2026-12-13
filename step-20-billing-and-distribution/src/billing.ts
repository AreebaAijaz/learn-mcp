import { env } from "cloudflare:workers";
import { z } from "zod";
import { confirmationMatches, sealConfirmation } from "./confirm";
import { companyForBillingObject, DatabaseUnavailableError, forTenant, type Db } from "./db";
import { listPlans, nextPlanUp, PAID_PLAN_IDS, PLAN_IDS, priceText, readCompanyPlan, type CompanyPlan, type PaidPlanId, type Plan, type PlanId } from "./plans";
import { SERVICE_IDENTITIES } from "./service-identity";
import { createCheckoutSession, planForPrice, StripeConfigError, StripeUnavailableError, verifyStripeSignature, type CheckoutSession } from "./stripe";
import { SHARED_DATABASE } from "./tenant-databases";
import { currentRole, type TenantContext } from "./tenant";
import { monthOf, resetsOn, usageMeterFor, type PlanLimit, type TakeResult } from "./usage";

/**
 * BILLING (step 20): plans, usage limits and Stripe, for the whole server.
 *
 * Where each decision is made (book lessons 17.9 and 20.15):
 *   - WHO MAY CALL: the server, on every tool call (meterCall, from
 *     src/guard.ts), against the company's plan and its usage this month in
 *     its UsageMeter Durable Object. Never the model, the widget or a tool
 *     description.
 *   - WHO HAS PAID: Stripe, told to us only by a webhook whose signature we
 *     verify. The company a payment belongs to comes from OUR record of the
 *     Checkout session (checkout_sessions), never from Stripe metadata or a
 *     client. Each event is applied once, and never undoes a newer one.
 *   - WHERE PAYMENT HAPPENS: on Stripe's Checkout page, opened outside the
 *     chat (a URL-mode elicitation or a plain link). No widget or form ever
 *     asks for card details.
 *
 * Billing data lives in the SHARED database for every company, as the tenant
 * catalog does, so the scope below names it outright.
 */

/** Billing rows are Stockroom's own data: always the shared database, with the company set. */
const billingScope = (orgId: string) => ({ orgId, database: SHARED_DATABASE });
const READ_TX = { readOnly: true } as const;

// --- What a call costs ---------------------------------------------------------------

/**
 * Tools that never count and are never refused, so a company at its limit can
 * still see where it stands and upgrade.
 */
export const FREE_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan", "whoami"]);
/**
 * Tools that take their own units (one per month a report covers) once the
 * user has agreed to the cost. The guard only checks that the limit isn't
 * already reached for them.
 */
export const SELF_CHARGING_TOOLS: ReadonlySet<string> = new Set(["start_sales_report", "generate_sales_report"]);
/** Every other tool call: one unit. */
export const UNITS_PER_CALL = 1;
/**
 * An action that would use at least this share of the plan's monthly units is
 * confirmed first (a form elicitation stating the share). On the free plan a
 * 12-month report (12 of 500 units, 2.4%) asks; on Pro (12 of 5,000) it doesn't.
 */
export const COST_CONFIRM_SHARE = 0.02;

const PLAN_NAMES: Record<PlanId, string> = { free: "Free", pro: "Pro", team: "Team" };

/** "show" (the default) puts upgrade links and prices in front of the user; "hide" is the ChatGPT-listing setting. */
export function upgradeLinksShown(): boolean {
  // Typed as "show" from wrangler.jsonc; a ChatGPT-listing deployment sets "hide".
  return (env.UPGRADE_LINKS as string) !== "hide";
}

/** A recoverable tool error, the same shape as server.ts's toolError(). */
function refusal(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}
export type Refusal = ReturnType<typeof refusal>;

// --- The plan check on every call --------------------------------------------------------

/** The company's plan limit from Neon (the source of truth), for the meter's copy. */
async function planLimitOf(orgId: string): Promise<PlanLimit> {
  const plan = await forTenant(billingScope(orgId), (db) => readCompanyPlan(db, orgId), READ_TX);
  return { planId: plan.planId, monthlyUnits: plan.monthlyUnits };
}

/**
 * Checks the month's limit in the company's meter and counts `units` if they
 * fit. The meter keeps a copy of the plan for a minute; without a fresh copy
 * it says so, and the plan is read from Neon and handed to it.
 */
async function take(tenant: Pick<TenantContext, "orgId">, units: number): Promise<TakeResult> {
  const meter = usageMeterFor(tenant);
  const month = monthOf();
  const first = await meter.take(tenant.orgId, { units, month });
  if (first.ok || first.reason !== "plan_unknown") return first;
  return meter.take(tenant.orgId, { units, month, plan: await planLimitOf(tenant.orgId) });
}

const USAGE_UNAVAILABLE = "Your company's usage could not be checked just now, so nothing was run. Try the same call again in a few seconds.";

/**
 * THE PLAN CHECK, run by src/guard.ts at the start of EVERY tool call, before
 * the tool does anything. Returns null if the call may go ahead (and has been
 * counted), or the recoverable error to send back instead. Fails closed: if
 * the meter or Neon can't be reached, nothing runs.
 */
export async function meterCall(tenant: TenantContext, tool: string): Promise<Refusal | null> {
  if (FREE_TOOLS.has(tool)) return null;
  let result: TakeResult;
  try {
    result = await take(tenant, SELF_CHARGING_TOOLS.has(tool) ? 0 : UNITS_PER_CALL);
  } catch (err) {
    console.error("usage check failed", { error: err instanceof Error ? err.name : "unknown", requestId: tenant.requestId });
    return refusal(USAGE_UNAVAILABLE);
  }
  if (result.ok) return null;
  if (result.reason === "plan_unknown") return refusal(USAGE_UNAVAILABLE);
  return refusal(await limitMessage(tenant, result));
}

/**
 * Takes `units` for a costly action (a report), after the user agreed to it.
 * Exact under concurrency: the meter adds them only if they still fit.
 */
export async function chargeUnits(tenant: TenantContext, units: number): Promise<{ ok: true } | { ok: false; result: Refusal }> {
  try {
    const result = await take(tenant, units);
    if (result.ok) return { ok: true };
    if (result.reason === "plan_unknown") return { ok: false, result: refusal(USAGE_UNAVAILABLE) };
    return { ok: false, result: refusal(await limitMessage(tenant, result, units)) };
  } catch (err) {
    console.error("usage charge failed", { error: err instanceof Error ? err.name : "unknown", requestId: tenant.requestId });
    return { ok: false, result: refusal(USAGE_UNAVAILABLE) };
  }
}

/**
 * The limit message: what happened, when it resets, and what can be done.
 * An owner or admin gets an upgrade link that opens Stripe outside the chat;
 * a member is told who can upgrade; with UPGRADE_LINKS=hide (a ChatGPT
 * listing) there is no link, price or plan promotion at all.
 */
async function limitMessage(tenant: TenantContext, r: { planId: PlanId; used: number; limit: number }, wanted = 1): Promise<string> {
  const month = monthOf();
  const parts = [
    wanted > 1
      ? `Monthly usage limit: this needs ${wanted} units, but your company's ${PLAN_NAMES[r.planId]} plan includes ${r.limit} units a month and ${r.used} are already used in ${month}.`
      : `Monthly usage limit reached: your company's ${PLAN_NAMES[r.planId]} plan includes ${r.limit} units a month, and all ${r.used} are used in ${month}.`,
    `Nothing was run or changed. The count resets on ${resetsOn(month)} (UTC).`,
  ];
  if (!upgradeLinksShown()) {
    parts.push("A company admin can review the company's plan outside this app.");
  } else if (tenant.role !== "admin") {
    parts.push("Only a company owner or admin can upgrade the plan: ask one of them to do it (they can ask for get_my_plan or upgrade_plan).");
  } else {
    const next = nextPlanUp(r.planId);
    if (next) {
      const url = await upgradeLink(tenant, next);
      parts.push(
        `To raise the limit now, upgrade to ${PLAN_NAMES[next]}: open this link in a browser. It opens Stripe's checkout page outside the chat and works for 10 minutes: ${url} . The plan changes only once Stripe confirms the payment.`,
      );
    } else {
      parts.push("This is the largest plan; contact Stockroom support for a higher limit.");
    }
  }
  parts.push("Don't retry this call until the count resets or the plan changes: it will fail the same way. Tell the user.");
  return parts.join(" ");
}

// --- Report costs (the form-mode confirmation) --------------------------------------------

export interface CostCheck {
  planName: string;
  limit: number;
  used: number;
  units: number;
  /** True when the action uses at least COST_CONFIRM_SHARE of the monthly limit. */
  needsConfirm: boolean;
  /** The sentence the confirmation states. */
  sentence: string;
}

/**
 * What an action of `units` would use of the company's plan, for the
 * confirmation shown before it starts. Refuses up front if it can't fit.
 */
export async function costOf(tenant: TenantContext, units: number): Promise<{ ok: true; cost: CostCheck } | { ok: false; result: Refusal }> {
  let plan: CompanyPlan;
  let used: number;
  try {
    plan = await forTenant(billingScope(tenant.orgId), (db) => readCompanyPlan(db, tenant.orgId), READ_TX);
    used = (await usageMeterFor(tenant).peek(tenant.orgId, monthOf())).used;
  } catch (err) {
    console.error("cost check failed", { error: err instanceof Error ? err.name : "unknown", requestId: tenant.requestId });
    return { ok: false, result: refusal(USAGE_UNAVAILABLE) };
  }
  if (used + units > plan.monthlyUnits) {
    return { ok: false, result: refusal(await limitMessage(tenant, { planId: plan.planId, used, limit: plan.monthlyUnits }, units)) };
  }
  const share = units / plan.monthlyUnits;
  const pct = Math.round(share * 1000) / 10;
  const left = plan.monthlyUnits - used - units;
  return {
    ok: true,
    cost: {
      planName: plan.name,
      limit: plan.monthlyUnits,
      used,
      units,
      needsConfirm: share >= COST_CONFIRM_SHARE,
      sentence: `It uses ${units} of your company's ${plan.monthlyUnits} monthly usage units (${pct}% of the ${plan.name} plan's limit); ${used} are used so far this month, so ${left} would be left.`,
    },
  };
}

// --- get_my_plan ----------------------------------------------------------------------------

export interface PlanOverview {
  plan: CompanyPlan;
  plans: Plan[];
  used: number;
  month: string;
  resetsOn: string;
  upgradeTo: PaidPlanId | null;
  upgradeUrl: string | null;
}

/** Everything get_my_plan shows. Reads; counts nothing. */
export async function planOverview(tenant: TenantContext): Promise<PlanOverview> {
  const [{ plan, plans }, view] = await Promise.all([
    forTenant(billingScope(tenant.orgId), async (db) => ({ plan: await readCompanyPlan(db, tenant.orgId), plans: await listPlans(db) }), READ_TX),
    usageMeterFor(tenant).peek(tenant.orgId, monthOf()),
  ]);
  const month = monthOf();
  const upgradeTo = upgradeLinksShown() ? nextPlanUp(plan.planId) : null;
  const upgradeUrl = upgradeTo && tenant.role === "admin" ? await upgradeLink(tenant, upgradeTo) : null;
  return { plan, plans, used: view.used, month, resetsOn: resetsOn(month), upgradeTo, upgradeUrl };
}

// --- Checkout -----------------------------------------------------------------------------------

/** The public origin, for links back to this Worker. */
function origin(): string {
  return new URL(env.BETTER_AUTH_URL).origin;
}

export type CheckoutOutcome = { ok: true; session: CheckoutSession } | { ok: false; message: string };

/**
 * Creates a Stripe Checkout session for the company and RECORDS IT against
 * that company in Neon before anyone sees the page, so the webhook can find
 * the company from our record. The caller has already checked that `userId`
 * is an owner or admin of `orgId` right now.
 */
export async function startCheckout(who: { orgId: string; userId: string }, plan: PaidPlanId): Promise<CheckoutOutcome> {
  try {
    const current = await forTenant(billingScope(who.orgId), (db) => readCompanyPlan(db, who.orgId), READ_TX);
    const wanted = (await forTenant(billingScope(who.orgId), (db) => listPlans(db), READ_TX)).find((p) => p.planId === plan);
    if (!wanted) return { ok: false, message: `There is no ${plan} plan.` };
    if (current.rank >= wanted.rank) {
      return { ok: false, message: `The company is already on the ${current.name} plan, which includes ${plan === current.planId ? "that" : "more than that"}. Nothing was changed.` };
    }
    const session = await createCheckoutSession({
      plan,
      orgId: who.orgId,
      successUrl: `${origin()}/billing/done?result=paid`,
      cancelUrl: `${origin()}/billing/done?result=cancelled`,
    });
    await forTenant(billingScope(who.orgId), (db) =>
      db.query("INSERT INTO checkout_sessions (session_id, org_id, plan_id, requested_by) VALUES ($1, $2, $3, $4)", [session.id, who.orgId, plan, who.userId]),
    );
    return { ok: true, session };
  } catch (err) {
    if (err instanceof StripeConfigError) return { ok: false, message: `${err.message} Nothing was charged.` };
    if (err instanceof StripeUnavailableError) return { ok: false, message: "Stripe could not be reached just now. Nothing was charged or changed. Try again in a minute." };
    if (err instanceof DatabaseUnavailableError) return { ok: false, message: "The billing database could not be reached just now. Nothing was charged or changed. Try again in a few seconds." };
    console.error("checkout start failed", { error: err instanceof Error ? err.name : "unknown" });
    return { ok: false, message: "The checkout could not be started. Nothing was charged or changed." };
  }
}

/** What an upgrade link is sealed to (confirm.ts's HMAC, the step 16 helper). */
const linkScope = (orgId: string, userId: string, plan: PaidPlanId) => ({ tool: "billing_upgrade_link", orgId, userId, subject: plan });

/**
 * A link that opens Stripe Checkout for this company OUTSIDE the chat: it
 * goes to /billing/upgrade on this Worker, which checks the seal (company,
 * user, plan, 10-minute expiry) and the user's role NOW, records a new
 * Checkout session for the company and redirects to Stripe.
 */
export async function upgradeLink(tenant: Pick<TenantContext, "orgId" | "userId">, plan: PaidPlanId): Promise<string> {
  const code = await sealConfirmation(linkScope(tenant.orgId, tenant.userId, plan));
  const query = new URLSearchParams({ plan, org: tenant.orgId, user: tenant.userId, code });
  return `${origin()}/billing/upgrade?${query}`;
}

const ID_PART = /^[A-Za-z0-9_-]{1,100}$/;

/** GET /billing/upgrade: the upgrade link, opened in a browser. */
export async function handleUpgradeLink(request: Request): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const plan = q.get("plan") ?? "";
  const org = q.get("org") ?? "";
  const user = q.get("user") ?? "";
  const code = q.get("code") ?? "";
  if (!upgradeLinksShown()) return billingPage(404, "Not available", "Upgrades are not offered from this app.");
  if (!(PAID_PLAN_IDS as readonly string[]).includes(plan) || !ID_PART.test(org) || !ID_PART.test(user)) {
    return billingPage(400, "Link not valid", "This upgrade link isn't valid. Ask for a new one in the chat (get_my_plan).");
  }
  const paid = plan as PaidPlanId;
  if (!(await confirmationMatches(code, linkScope(org, user, paid)))) {
    return billingPage(400, "Link expired", "This upgrade link has expired or isn't valid. Ask for a new one in the chat (get_my_plan); each link works for 10 minutes.");
  }
  // The role NOW, not when the link was made: a demoted admin's link stops working.
  if ((await currentRole(env.AUTH_DB, org, user)) !== "admin") {
    return billingPage(403, "Not allowed", "Only a company owner or admin can change the company's plan. Nothing was changed.");
  }
  const outcome = await startCheckout({ orgId: org, userId: user }, paid);
  if (!outcome.ok) return billingPage(409, "No checkout", outcome.message);
  return new Response(null, { status: 303, headers: { location: outcome.session.url, "cache-control": "no-store" } });
}

/** GET /billing/done: where Stripe sends the browser back. Says nothing has changed until Stripe confirms. */
export function handleBillingDone(request: Request): Response {
  const result = new URL(request.url).searchParams.get("result");
  if (result === "paid") {
    return billingPage(200, "Thank you", "Stripe has your payment. The company's plan changes as soon as Stripe confirms it to Stockroom, usually within a few seconds. Go back to the chat and ask to see your plan (get_my_plan).");
  }
  return billingPage(200, "No change", "The checkout was closed without paying, so nothing was charged and the plan is unchanged. You can close this tab.");
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function billingPage(status: number, title: string, message: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stockroom: ${escapeHtml(title)}</title>
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:30rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" } });
}

// --- The Stripe webhook -----------------------------------------------------------------------

/** The events this server acts on (DISTRIBUTION.md lists them for the dashboard). */
export const STRIPE_EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"] as const;

const StripeEventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/),
  type: z.string().max(100),
  created: z.number().int().positive(),
  livemode: z.boolean().optional(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
export type StripeEvent = z.infer<typeof StripeEventSchema>;

export type EventOutcome =
  | "applied"
  | "duplicate"
  | "older_than_applied"
  | "unknown_session"
  | "other_subscription"
  | "unpaid"
  | "no_change"
  | "ignored_type"
  | "ignored_live_mode";

/** The biggest body accepted: Stripe events are a few kilobytes. */
const MAX_WEBHOOK_BYTES = 256 * 1024;

/**
 * POST /stripe/webhook. The order matters:
 *   1. the signature is checked on the RAW body, before anything parses it;
 *   2. only then is the JSON read, with a schema;
 *   3. a live-mode event is ignored (this server is test mode only);
 *   4. the event is applied once (applyStripeEvent).
 * 400 for a bad signature or body (Stripe stops), 503 when the database is
 * down (Stripe retries later), 200 otherwise, with the outcome.
 */
export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_WEBHOOK_BYTES) return Response.json({ error: "too large" }, { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_WEBHOOK_BYTES) return Response.json({ error: "too large" }, { status: 413 });
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature")))) {
    console.error("stripe webhook refused: bad signature");
    return Response.json({ error: "invalid signature" }, { status: 400 });
  }
  let event: StripeEvent;
  try {
    event = StripeEventSchema.parse(JSON.parse(raw));
  } catch {
    return Response.json({ error: "invalid event" }, { status: 400 });
  }
  if (event.livemode === true) return Response.json({ received: true, outcome: "ignored_live_mode" satisfies EventOutcome });
  try {
    const outcome = await applyStripeEvent(event);
    // IDs and labels only: never customer emails, names or amounts.
    console.log(JSON.stringify({ event: "stripe_webhook", actor: SERVICE_IDENTITIES.billing.id, stripeEvent: event.id, type: event.type, outcome }));
    return Response.json({ received: true, outcome });
  } catch (err) {
    console.error("stripe webhook failed; Stripe will retry", { error: err instanceof Error ? err.name : "unknown", stripeEvent: event.id });
    return Response.json({ error: "temporarily unavailable" }, { status: 503 });
  }
}

/** Thrown inside the transaction when another delivery recorded the event first: everything rolls back. */
class DuplicateEvent extends Error {}

const SUB_ID = /^sub_[A-Za-z0-9]{1,200}$/;
const CUS_ID = /^cus_[A-Za-z0-9]{1,200}$/;
const str = (v: unknown, shape: RegExp): string | null => (typeof v === "string" && shape.test(v) ? v : null);

/** Subscription statuses that end the paid plan. */
const ENDED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

/**
 * Applies one verified Stripe event, at most once:
 *   1. which Stripe object it is about (a Checkout session, or a subscription);
 *   2. the company, from OUR record of that object (db.ts's one narrow lookup);
 *      nothing in the event's metadata or client_reference_id is read;
 *   3. in ONE transaction with that company set (forTenant), after a
 *      per-company lock: skip an event already recorded, skip an event older
 *      than the plan change already applied, apply the change, and record the
 *      event ID (a second delivery racing this one rolls back);
 *   4. after the commit, push the new limit to the company's UsageMeter.
 */
export async function applyStripeEvent(event: StripeEvent): Promise<EventOutcome> {
  if (!(STRIPE_EVENTS as readonly string[]).includes(event.type)) return "ignored_type";
  const objectId = event.data.object.id;
  if (typeof objectId !== "string") return "unknown_session";
  const orgId = await companyForBillingObject(objectId);
  if (!orgId) {
    console.log("stripe event for a session this server never created", { stripeEvent: event.id, type: event.type });
    return "unknown_session";
  }

  let pushed: PlanLimit | null = null;
  let outcome: EventOutcome;
  try {
    outcome = await forTenant(billingScope(orgId), async (db) => {
      // One event at a time per company, so "older than applied" is decided on settled data.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`billing:${orgId}`]);
      if ((await db.query("SELECT 1 FROM stripe_events WHERE event_id = $1", [event.id])).length > 0) throw new DuplicateEvent();
      const decided = await decide(db, orgId, event);
      const recorded = await db.query(
        `INSERT INTO stripe_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
        [event.id, orgId, event.type, event.created, decided.outcome],
      );
      if (recorded.length === 0) throw new DuplicateEvent();
      pushed = decided.plan;
      return decided.outcome;
    });
  } catch (err) {
    if (err instanceof DuplicateEvent) return "duplicate";
    throw err;
  }
  if (pushed) {
    // Best effort: if this fails, the meter re-reads Neon within PLAN_TTL_MS.
    await usageMeterFor({ orgId })
      .setPlan(orgId, pushed)
      .catch((err: unknown) => console.error("usage meter plan push failed", { error: err instanceof Error ? err.name : "unknown" }));
  }
  return outcome;
}

interface Current {
  plan_id: PlanId;
  stripe_subscription_id: string | null;
  last_event_created: string;
}

/** Decides what the event changes, and changes it, inside applyStripeEvent's transaction. */
async function decide(db: Db, orgId: string, event: StripeEvent): Promise<{ outcome: EventOutcome; plan: PlanLimit | null }> {
  const object = event.data.object;
  const [current] = await db.query<Current>(
    "SELECT plan_id, stripe_subscription_id, last_event_created FROM company_plans WHERE org_id = $1 FOR UPDATE",
    [orgId],
  );
  // An event created before the change already applied is older news: it must not undo it.
  if (current && Number(current.last_event_created) > event.created) return { outcome: "older_than_applied", plan: null };

  const plans = await listPlans(db);
  const byId = new Map(plans.map((p) => [p.planId, p]));
  const oldRank = byId.get(current?.plan_id ?? "free")!.rank;

  let planId: PlanId;
  let status: string;
  let subscriptionId: string | null = null;
  let customerId: string | null = null;
  let ended = false;

  if (event.type === "checkout.session.completed") {
    const sessionId = object.id as string;
    // OUR record of the session says which plan was bought, for which company.
    const [session] = await db.query<{ plan_id: PlanId }>("SELECT plan_id FROM checkout_sessions WHERE session_id = $1 AND org_id = $2", [sessionId, orgId]);
    if (!session) return { outcome: "unknown_session", plan: null };
    if (object.payment_status === "unpaid") return { outcome: "unpaid", plan: null };
    subscriptionId = str(object.subscription, SUB_ID);
    customerId = str(object.customer, CUS_ID);
    planId = session.plan_id;
    status = "active";
    await db.query(
      "UPDATE checkout_sessions SET completed_at = coalesce(completed_at, now()), subscription_id = coalesce($2, subscription_id) WHERE session_id = $1 AND org_id = $3",
      [sessionId, subscriptionId, orgId],
    );
  } else {
    // customer.subscription.updated / .deleted: the subscription a Checkout session of ours started.
    subscriptionId = str(object.id, SUB_ID);
    if (!current) return { outcome: "no_change", plan: null };
    if (current.stripe_subscription_id && current.stripe_subscription_id !== subscriptionId) return { outcome: "other_subscription", plan: null };
    customerId = str(object.customer, CUS_ID);
    const stripeStatus = typeof object.status === "string" && /^[a-z_]{1,30}$/.test(object.status) ? object.status : "unknown";
    ended = event.type === "customer.subscription.deleted" || ENDED_STATUSES.has(stripeStatus);
    status = event.type === "customer.subscription.deleted" ? "canceled" : stripeStatus;
    const items = (object.items as { data?: Array<{ price?: { id?: unknown } }> } | undefined)?.data;
    planId = ended ? "free" : (planForPrice(items?.[0]?.price?.id) ?? current.plan_id);
  }

  const plan = byId.get(planId)!;
  const downgraded = plan.rank < oldRank || (ended && oldRank > 0);
  await db.query(
    `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created, downgraded_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN now() END, now())
     ON CONFLICT (org_id) DO UPDATE SET
       plan_id = EXCLUDED.plan_id,
       status = EXCLUDED.status,
       stripe_customer_id = coalesce(EXCLUDED.stripe_customer_id, company_plans.stripe_customer_id),
       stripe_subscription_id = coalesce(EXCLUDED.stripe_subscription_id, company_plans.stripe_subscription_id),
       last_event_created = EXCLUDED.last_event_created,
       downgraded_at = CASE WHEN $7 THEN now() ELSE company_plans.downgraded_at END,
       updated_at = now()`,
    [orgId, planId, status, customerId, subscriptionId, event.created, downgraded],
  );
  return { outcome: "applied", plan: { planId, monthlyUnits: plan.monthlyUnits } };
}

// --- Queued work after a cancellation ------------------------------------------------------------

export const PLAN_CANCELLED_REASON =
  "The company's subscription was cancelled (or moved to a lower plan) after this work was queued, so it was stopped before finishing. Nothing more was written. Start it again if the current plan allows it.";

/**
 * When the company's plan last went down (ms since 1970), or null. Queue
 * consumers and Workflow steps read it right before each consequential step,
 * like the membership re-check: work queued on a plan the company no longer
 * has stops instead of finishing.
 */
export async function planDowngradedAt(orgId: string): Promise<number | null> {
  const rows = await forTenant(
    billingScope(orgId),
    (db) => db.query<{ at: number | null }>("SELECT (extract(epoch FROM downgraded_at) * 1000)::float8 AS at FROM company_plans WHERE org_id = $1", [orgId]),
    READ_TX,
  );
  return rows[0]?.at ?? null;
}

/** True if the plan went down after the work was queued (`queuedAt`: an ISO time or ms). */
export function stoppedByPlanChange(downgradedAt: number | null, queuedAt: string | number): boolean {
  if (downgradedAt === null) return false;
  const queued = typeof queuedAt === "number" ? queuedAt : Date.parse(queuedAt);
  return Number.isFinite(queued) && downgradedAt > queued;
}

/** For get_my_plan's text. */
export function planLine(p: Plan): string {
  return `${p.name}: ${p.monthlyUnits.toLocaleString("en-US")} units a month, ${priceText(p.priceUsdCents)}`;
}

export { PLAN_IDS, PLAN_NAMES };
