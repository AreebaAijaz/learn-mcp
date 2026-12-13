https://learn-mcp-step-20.muhammadaijaz3333.workers.dev/mcp

# Step 20 notes: billing, usage limits and distribution

## How it was built

- **Copied from step 19** (source and config only; not README.md, NOTES.md, screenshots, `evals/dashboard-manual-results.md`, node_modules, dist or `.dev.vars`) and renamed to `learn-mcp-step-20` everywhere: Worker name, server name and version 0.20.0, `BETTER_AUTH_URL`, queue and Workflow names, the confirmation key's salt.
- **Own resources:** KV namespace `learn-mcp-step-20-settings`, queues `learn-mcp-step-20-order-imports`, `learn-mcp-step-20-events` and their `-dlq` queues, rate-limit namespace `1020`, and a new Durable Object class `UsageMeter` (migration tag `v3`).
- **Plans in Neon** (`db/migrations/0020_billing.sql`, additive): `plans` (Free 500, Pro 5,000, Team 25,000 units a month), `company_plans`, `checkout_sessions` and `stripe_events`, each with row-level security forced and the same `tenant_isolation` policy as the other tables. Billing rows always live in the shared database, also for dedicated companies.
- **Usage meter** (`src/usage.ts`): one Durable Object per company, named `org:<orgId>`. The tool guard (`src/guard.ts`) checks it at the start of every tool call. One call is one unit; a report uses one unit per month it covers. `get_my_plan`, `upgrade_plan` and `whoami` are free, so a company at its limit can still see why and upgrade. A Durable Object handles one request at a time, so 20 calls at once can't pass the limit.
- **Limit message:** says the limit is reached, nothing was run and when the count resets. Owners and admins also get an upgrade link that opens Stripe's page outside the chat; members are told to ask an owner or admin.
- **Stripe, test mode only** (`src/stripe.ts`, plain `fetch`, no SDK): the server creates the Checkout session for the signed-in company, only for an owner or admin, and stores the session ID against that company. Keys that aren't `sk_test_` or `rk_test_` are refused.
- **Webhook** (`/stripe/webhook`, `src/billing.ts`): checks Stripe's signature on the raw body, finds the company from our stored session or subscription ID through one narrow read-only lookup (`companyForBillingObject` in `src/db.ts`), then sets the tenant with `forTenant()` before changing the plan. Each event ID is stored and processed once; an event older than the last one applied is ignored. Metadata and `client_reference_id` are never trusted.
- **Tools:** `get_my_plan` (read-only, plan and usage widget `ui://stockroom/plan-usage.html`, no checkout in it) and `upgrade_plan` (URL-mode elicitation to Stripe Checkout, a plain link for clients without it; the plan changes only when the webhook says so).
- **Cost confirmation:** a report that uses at least 2% of the monthly limit asks first, through step 16's sealed confirmation (form elicitation, or a two-call code), and says how many units it uses and how many are left. A 12-month report on Free (2.4%) asks; on Pro it doesn't.
- **Cancellation:** when a plan ends or drops, `downgraded_at` is set. Queued imports and report runs created before it stop at their next run-time check, recorded as cancelled by `service:billing`.
- **Architecture rules** R2, R3 and R6 were widened for the new homes (`app.billing_lookup`, `src/usage.ts`, `src/stripe.ts`) in `ARCHITECTURE.md`, `scripts/check-architecture.sh` and `test/node/architecture.node.ts`, committed separately before the code.
- **Skill:** `monthly-sales-review` 1.2.0 adds the `get_my_plan` and `upgrade_plan` intents and says to stop at the limit and never ask for card details.
- **Distribution:** `DISTRIBUTION.md` (directory checklist, privacy and terms drafts, reviewer account, screenshots, the ChatGPT setting `UPGRADE_LINKS = "hide"` for OpenAI guideline 5.1, and what is still missing). Not submitted.

## Deviations

- **Shared D1, Hyperdrive and Neon.** Step 20 binds step 13's D1 database and the same Hyperdrive configs and Neon branch as steps 13 to 19, because the free plan's slots are full. `BETTER_AUTH_SECRET` is the same value. Migration 0020 is additive, so earlier steps keep working.
- **Still on Wrangler, not the Cloudflare CLI.** `wrangler.jsonc` and `wrangler deploy`; `cf migrate` was not run. `compatibility_date` is unchanged from step 19.
- **No staging environment:** production only.
- **Stripe test mode only.** No live keys, no real payments.
- **No new CI workflow.** Tests were run locally.
- **Free limit lowered temporarily for the live test.** Reaching the Free plan's 500 units by hand was not practical, so `src/plans.ts` reads an optional `FREE_PLAN_UNITS` var.
  - It can only lower the Free plan's limit below what `public.plans` holds, never raise it or change a paid plan, and it is ignored when unset or invalid.
  - It is set only at deploy time on the command line (`npm run deploy -- --var FREE_PLAN_UNITS:8`), never in `wrangler.jsonc`. There is no endpoint, tool or reset for it.
  - Deployed with the limit at 8 on 2026-12-13 as version `b6a42e00-71e5-492d-9be9-3458e113892a`, for the screenshots.
  - Restored to 500 afterwards with a plain `npm run deploy` (no var), as version `fbf4865f-3e6e-4fc8-83a4-370fc2bf1d8d`.
- **One extra row-level security policy.** Every company table has exactly one policy (`tenant_isolation`), except `checkout_sessions`, which also has a read-only `billing_lookup` policy. Stripe's webhook has no signed-in company, so it needs a way to find which company owns a Stripe session from our own record before it sets that company with `forTenant()`.
  - The policy is SELECT only and matches nothing unless a transaction-local setting (`app.billing_lookup`) equals the row's session or subscription ID.
  - Only `companyForBillingObject()` in `src/db.ts` sets that value, enforced by architecture rule R2 for `set_config`. It runs in a read-only transaction with no company set.
  - `test/row-level-security.test.ts` allows exactly this one extra policy and fails on any other. It also checks that company A can't read company B's sessions or plan, even by ID.
  - It still widens one table, and a raw `SET LOCAL` outside `db.ts` would get past R2, so review would have to catch it. Details are in `TENANCY.md`. This is my own design choice; it has not been reviewed by an instructor.

## Live tests

Run on 2026-12-13 against the production Worker `learn-mcp-step-20`, with Stripe in test mode. In ChatGPT the plugin is named "Stockroom Step 20".

- **Free limit lowered to 8** for the test (version `b6a42e00-71e5-492d-9be9-3458e113892a`), then restored to 500 (version `fbf4865f-3e6e-4fc8-83a4-370fc2bf1d8d`). See Deviations.
- **Limit reached in both clients:** in Claude with company A, and in ChatGPT with its own company, so there were two separate upgrades.
- **Test-mode Pro upgrade through Stripe Checkout** in both.
- **The webhook confirmed the plan** change to Pro.
- **`get_my_plan` showed Pro** afterwards in both Claude and ChatGPT.
- **The thank-you page works** (`/billing/done`).


## Reflection

**What I learned**:A paid plan only changes when Stripe's signed webhook says so, never from what the chat or the client sends, and the usage limit is checked on every tool call.
**What was hard and how I got past it**:Sign-in failed in both clients because BETTER_AUTH_SECRET wasn't set on the new Worker. I found it by comparing with step 19 and fixed it by setting the secret.
**What I will learn next on my own**:How to list an app in the Claude and ChatGPT directories, and why ChatGPT doesn't allow upgrade links
