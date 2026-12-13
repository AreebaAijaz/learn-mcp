import { env } from "cloudflare:workers";
import { z } from "zod";
import type { PaidPlanId } from "./plans";

/**
 * Step 20: the ONLY file that talks to Stripe or reads its keys.
 *
 *   - createCheckoutSession(): asks Stripe for a hosted Checkout page for one
 *     plan. Card details are typed on Stripe's page, outside the chat; this
 *     server never sees them.
 *   - verifyStripeSignature(): checks a webhook's Stripe-Signature header
 *     against the RAW request body, before anything parses it.
 *
 * TEST MODE ONLY. A key that isn't a test key (sk_test_ or rk_test_) is
 * refused, and an event with livemode true is ignored (src/billing.ts), so
 * this bootcamp server can never take a real payment.
 *
 * Secrets (set by the learner with `npx wrangler secret put`, never in a file):
 *   STRIPE_SECRET_KEY      sk_test_... (or a restricted rk_test_ key that may
 *                          only create Checkout sessions)
 *   STRIPE_WEBHOOK_SECRET  whsec_... from the webhook endpoint in the dashboard
 *   STRIPE_PRICE_PRO, STRIPE_PRICE_TEAM   the test-mode price IDs (price_...)
 *
 * No Stripe SDK: two HTTPS calls' worth of code is easier to read than a
 * dependency, and the signature check is the documented HMAC-SHA256.
 */

const STRIPE_API = "https://api.stripe.com/v1";
/** How old a webhook's signed timestamp may be (Stripe's default tolerance). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export class StripeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeConfigError";
  }
}

export class StripeUnavailableError extends Error {
  constructor(public readonly status: number) {
    super(`Stripe could not create the Checkout session (HTTP ${status}).`);
    this.name = "StripeUnavailableError";
  }
}

export interface CheckoutSession {
  /** cs_test_... : recorded against the company before the user ever sees the page. */
  id: string;
  /** Stripe's hosted page. Opened outside the chat. */
  url: string;
}

/** The price ID for a plan, from the Worker's secrets. */
export function priceIdFor(plan: PaidPlanId): string {
  const id = plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
  if (!id || !/^price_[A-Za-z0-9]{1,200}$/.test(id)) throw new StripeConfigError(`The Stripe price for the ${plan} plan is not set on this server.`);
  return id;
}

/** The plan a Stripe price belongs to, or null for a price this server doesn't sell. */
export function planForPrice(priceId: unknown): PaidPlanId | null {
  if (typeof priceId !== "string") return null;
  if (env.STRIPE_PRICE_PRO && priceId === env.STRIPE_PRICE_PRO) return "pro";
  if (env.STRIPE_PRICE_TEAM && priceId === env.STRIPE_PRICE_TEAM) return "team";
  return null;
}

function testModeKey(): string {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeConfigError("Stripe is not set up on this server (no STRIPE_SECRET_KEY).");
  if (!/^(sk|rk)_test_/.test(key)) throw new StripeConfigError("This server takes Stripe TEST keys only (sk_test_ or rk_test_).");
  return key;
}

const CheckoutResponse = z.object({ id: z.string().regex(/^cs_[A-Za-z0-9_]{1,250}$/), url: z.url() });

/**
 * Creates a subscription Checkout session for one plan. The company is NOT
 * sent as anything Stripe hands back to us for trust: the caller records the
 * returned session ID against the company in Neon, and the webhook finds the
 * company from that record. client_reference_id is only a label for people
 * reading the Stripe dashboard.
 */
export async function createCheckoutSession(input: { plan: PaidPlanId; orgId: string; successUrl: string; cancelUrl: string }): Promise<CheckoutSession> {
  if (env.STRIPE_TRANSPORT === "test") return fakeSession();
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceIdFor(input.plan),
    "line_items[0][quantity]": "1",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    client_reference_id: input.orgId,
  });
  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${testModeKey()}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    // Status only: Stripe's error body can echo request values.
    console.error("stripe checkout create failed", { status: response.status });
    throw new StripeUnavailableError(response.status);
  }
  const parsed = CheckoutResponse.safeParse(await response.json());
  if (!parsed.success) throw new StripeUnavailableError(502);
  return parsed.data;
}

/** Tests only (STRIPE_TRANSPORT=test, set by vitest.config.ts): a made-up session, no network. */
function fakeSession(): CheckoutSession {
  const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
  return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** HMAC-SHA256 of `${timestamp}.${payload}` with the webhook secret, as hex: Stripe's v1 scheme. */
export async function stripeSignature(secret: string, timestamp: number, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${payload}`)));
}

/**
 * True only if `header` (Stripe-Signature: t=...,v1=...,v1=...) holds a v1
 * signature of exactly these raw bytes made with our webhook secret, and its
 * timestamp is within the tolerance. Compared in constant time. The body must
 * be the raw text: parsing and re-serializing JSON changes the bytes.
 */
export async function verifyStripeSignature(rawBody: string, header: string | null, now = Date.now()): Promise<boolean> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !header) return false;
  let timestamp = NaN;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s.trim());
    if (k === "t") timestamp = Number(v);
    else if (k === "v1" && v && /^[0-9a-f]{64}$/.test(v)) signatures.push(v);
  }
  if (!Number.isInteger(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Math.floor(now / 1000) - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const want = encoder.encode(await stripeSignature(secret, timestamp, rawBody));
  return signatures.some((s) => {
    const got = encoder.encode(s);
    return got.length === want.length && crypto.subtle.timingSafeEqual(got, want);
  });
}
