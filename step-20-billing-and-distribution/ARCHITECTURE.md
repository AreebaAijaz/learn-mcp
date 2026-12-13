# Architecture: learn-mcp-step-20

Coding agents write most changes to this server, and nobody reads every line. So the shape of the server is governed by a few boundaries, and `scripts/check-architecture.sh` blocks any change that crosses one. CI runs it on every push (`.github/workflows/step-17-ci.yml`), and `test/node/architecture.node.ts` proves each rule still catches its crossing.

**Changing a rule.** A rule and the code it governs never change in the same commit. Propose the rule change on its own, with the reason, get it reviewed, then change the code.

**Step 20's rule change** (its own commit, before the billing code): R2 also covers `app.billing_lookup`, the setting behind the Stripe webhook's one narrow lookup, so only `src/db.ts` may set it; R3 allows `src/usage.ts` (the per-company UsageMeter, named with `companyObjectName()`); R6 allows `src/stripe.ts` to read the two Stripe secrets, so no other file can. Reason: billing needs a per-company counter and Stripe keys, and each gets exactly one home.

## The modules

| Module | Owns |
| --- | --- |
| `src/index.ts` | Routing, the token check, tenant resolution, the per-user rate limit |
| `src/tenant.ts` | Whose request it is (company, user, role, request ID) and every tenant-scoped name: KV keys, Durable Object names, Workflow IDs, envelopes |
| `src/db.ts` | The only door to Postgres: `forTenant()` opens one transaction per piece of work and sets the company for row-level security |
| `src/guard.ts` | Wraps every tool, resource and prompt: OAuth scope, audit row, structured log line |
| `src/server.ts` and the tool modules | Tools, resources and prompts. They receive the tenant context and call `forTenant()`, the state helpers and the queue/Workflow helpers |
| `src/settings.ts` | The only KV user (per-company settings cache) |
| `src/user-state.ts`, `src/event-hub.ts`, `src/usage.ts` | The Durable Objects, reached only through `userStateFor()`, `eventHubFor()` and (step 20) `usageMeterFor()` |
| `src/billing.ts` | Step 20: the plan check on every call, report costs, Checkout, the Stripe webhook's handling, and the downgrade check for queued work. Reads and writes billing rows only through `forTenant()` on the shared database |
| `src/stripe.ts` | Step 20: the only file that calls Stripe or reads its keys (test mode only) |
| `src/dashboard.ts` | Step 19: the queries behind get_kpi_summary, get_sales_forecast and get_city_performance, run only inside `forTenant()` |
| `widgets/` | React pages that run in the client's browser and get data only from tool results |
| `widgets/lib.tsx` | Step 19: the widget library (KPI card, table, charts, form fields, report section). Renders every value as text; imports only React |

## Rules the check enforces

| Rule | Boundary | Allowed only in |
| --- | --- | --- |
| **R1** | Importing the Postgres driver (`pg`) | `src/db.ts` |
| **R2** | Opening, committing or rolling back a transaction, or setting `app.tenant_id` or (step 20) `app.billing_lookup` (a `SAVEPOINT` inside `forTenant`'s transaction is fine) | `src/db.ts` |
| **R3** | Getting a Durable Object stub (`getByName`, `idFromName`, `newUniqueId`), and then only with `tenantObjectName()` or `companyObjectName()` | `src/user-state.ts`, `src/event-hub.ts`, `src/usage.ts` |
| **R4** | Using the KV binding (`env.SETTINGS`), whose keys come from `tenantKey()`; building an `org:...` name by hand | `src/settings.ts`; `src/tenant.ts` |
| **R5** | A schema field for a company or user (`orgId`, `userId`, `org_id`, `companyId`, `tenantId`, ...) | Output, payload and envelope schemas only (a const named `...Output`, `...Payload` or `...Envelope`). Never a tool input: the company and user come from the token |
| **R6** | Reading a secret from `env` (`..._SECRET`, `..._SECRET_KEY`, `..._TOKEN`, `..._PASSWORD`, `..._API_KEY`, `..._DATABASE_URL`) | `src/auth-instance.ts`, `src/confirm.ts`, `src/stripe.ts` (step 20: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) |
| **R7** | A widget importing server code (`../src/`, `cloudflare:`, `pg`, `agents`) | Nowhere |

What the check cannot catch is listed at the top of `scripts/check-architecture.sh`: indirect crossings (re-exports, aliases, dynamic imports), whether code inside an allowed file is correct (the row-level security and cross-tenant tests cover that), and `scripts/` and `test/`, which may use the driver on purpose.

## Run it

```text
npm run check:architecture
```

It prints `FAIL [rule] file:line  what` for each crossing and exits 1, exits 2 if a folder or file it needs is missing or a search fails, and exits 0 when every rule holds.
