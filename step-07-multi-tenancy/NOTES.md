# Step 07 notes: multi-tenancy

**Live server:** https://learn-mcp-step-07.muhammadaijaz3333.workers.dev/mcp

The full comparison, decision and test results are in [TENANCY.md](TENANCY.md).

## What I built

- **Decision.** Most companies share one schema, with row-level security. An enterprise tier gets a dedicated Neon database. Because my main Neon project was at its 10-branch limit, the dedicated database is a **separate free Neon project**, reached through its own Hyperdrive config.
- **One tenant context per request** (`src/tenant.ts`).
  - `resolveTenant()` takes the user and company from the verified token. It re-reads the role from D1 on every request, so removing or demoting someone takes effect on their next call.
  - It also adds a `requestId`.
  - No tool takes a company or user ID: every input schema is `.strict()`, so an extra `org_id` is rejected.
  - Helpers build tenant-prefixed names (`org:<orgId>:...`) and the background-work envelope (`orgId`, `userId`, `requestId`).
- **Tenant router** (`src/tenant-router.ts`, `src/db.ts`).
  - The catalog table `public.tenants` (`0008_tenants.sql`) lists every company that isn't on the shared tier.
  - On a request's first database call, `forTenant()` reads the company's row inside that same transaction:
    - a shared company carries on in that transaction;
    - a dedicated company moves to its own Hyperdrive binding.
  - The answer is kept for the rest of the request.
  - It fails closed. A binding outside the allow-list, or one missing from `wrangler.jsonc`, refuses the call; it never falls back to the shared database.
  - Tools don't know which tier they're on.
- **Bindings.** `HYPERDRIVE` (the shared `step-07` branch) and `HYPERDRIVE_ENTERPRISE` (the enterprise project) both have query caching **off**. Each points at its database's `stockroom_app` role, which has no `BYPASSRLS`.
- **Migrations to every database.** `npm run db:migrate:all` runs the same numbered migrations on the shared database and on each dedicated one. It stops at the first failure, and it fails if the databases end at different versions. Both are at `0009`.
- **Operator scripts.**
  - `npm run tenant:set` moves a company to a tier. It refuses a company that already has rows in the shared database.
  - `npm run db:seed -- --database enterprise` seeds the dedicated database.
  - `npm run admin:verify-email` marks an invited user's email as verified, because the server sends no email.
- **Company tools.**
  - `list_my_companies`
  - `get_company_settings`: settings live in Neon (`0009_company_settings.sql`) and are cached in KV under `org:<orgId>:settings` for 5 minutes.
  - `update_company_settings` (admin only): clears the cache after the write.
  - `invite_member` (admin only): returns an accept link.
  - `remove_member` (admin only, destructive):
    - also deletes that person's refresh tokens and consents for the company;
    - refuses removing yourself or the last admin;
    - gives the same answer for an unknown email and someone in another company.
- **Paging cursor.** A `list_orders` cursor is tied to the company and user it was made for. Someone else's cursor is refused.

## Which check caught which bug

I planted each bug on its own, ran `test/tenancy`, then restored the file.

| Planted bug | Failing tests | Caught by |
|---|---|---|
| 1. The router ignores the tier (every company goes to the shared database) | 9 | The router tests, and the cross-tenant tests for removal on both tiers, interleaved calls and own-database rows |
| 2. The `list_orders` cursor isn't tied to the company and user | 1 | Cross-tenant: "refuses a list_orders cursor that B was given" |
| 3. The member list loses its company filter (`OR 1 = 1`) | 1 | Cross-tenant: "sees nothing of B's through every read tool". D1 has no row-level security, so this test is the only check for member data |
| 4. The settings cache key leaves out the company | 3 | The company-tools tests, and cross-tenant: "B's cache entry is B's alone" |
| 5. `whoami` accepts an `org_id` argument | 3 | The tenant-context tests (no input named like a company or user), and cross-tenant: "refuses an argument naming B" |

Along the way I found a step 6 test that passed for the wrong reason. The data-matrix resource read sent no URI header, so it was checking an error message, not real content. It now checks the content.

## Evidence

- Tests: 263 passing in 24 files, against the empty `step-07-test` branch. Each run makes its own shared and enterprise databases there. The typecheck is clean.
  - The cross-tenant suite has 16 tests, run with one shared-tier and one dedicated-tier company.
  - One run had a single 30-second timeout in `business-questions.test.ts`. The file passed 15/15 when run alone, and the next full run passed 263/263.
- Live `/mcp` returns `401` without a token. The OAuth metadata returns `200`.
- Hyperdrive: `wrangler hyperdrive get` shows `caching: disabled` for both configs.
- Screenshots:
  - **`claude.png` (Claude):** a user in company `QQki…`, an admin on the **shared** tier, sees its own orders. On 2026-12-07 it has two orders, SO-10368 and SO-10344. Asked to pass another company's `org_id`, Claude declined before calling the tool.
  - **`chatgpt.png` (ChatGPT):** a user in company `BN8k…`, an admin on the **dedicated** tier, sees its own orders. On 2026-12-07 it has only SO-10344. ChatGPT *did* send `org_id: QQki…` to `list_orders`, and the server rejected it ("Additional properties are not allowed ('org_id' was unexpected)"), so no orders came back.
  - Both companies were seeded with the same sample data, so their older orders look alike. SO-10368 was created later in the shared company only, and it doesn't appear in the dedicated company. That shows each user reads only their own company's database.

## Reflection

- **What I learned:** Every company's data is confidential, so no one outside the company should ever be able to see it.
- **What was hard and how I got past it:** My Neon project was at its branch limit, so I created a new free project for the enterprise database.
- **What I will learn next on my own:** pgvector, for the next step.