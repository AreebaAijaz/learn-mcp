# Tenancy decision record: learn-mcp-step-20

Stockroom serves many small distributors on a shared plan and one large retailer that wants its own database (and, later, its own sign-in) from **one deployment**. This record compares the three ways to keep companies' data apart, says which one the server uses for which kind of customer, and lists every place the server touches company data. It is updated with the cross-tenant test results at the end of the step.

**Sources read (2026-12-08):** [Neon: Multitenancy with Neon](https://neon.com/docs/guides/multitenancy), [Neon plans](https://neon.com/docs/introduction/plans), book lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.13](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/proving-the-sign-in-keeps-companies-apart/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/), and field-guide checklists F7 and F9.

## The three isolation models

| | **Shared schema + row-level security** (pool) | **Schema per tenant** (bridge) | **Database or Neon project per tenant** (silo) |
| --- | --- | --- | --- |
| **What it is** | One set of tables. Every business row carries `org_id`; RLS policies on `current_setting('app.tenant_id', true)` filter every query. | One Postgres schema per company (`tenant_acme.orders`, …) in a shared database; the connection's `search_path` picks the company. | A separate database for each company. On Neon that is either a database on a shared branch (shared compute) or its own **project** (own compute, storage, region and restore history). |
| **Isolation** | Enforced by the database per transaction, so a tool that forgets its `WHERE` still sees only its own company's rows (19.7). It holds only if the connector role has no `BYPASSRLS`, every table has RLS forced, there's no `SECURITY DEFINER` route, and the company is set per transaction, never per connection (19.9, 19.10). Keys and unique checks still span companies unless `org_id` is in them. | Depends on which schema the connection points at. A wrong or leftover `search_path` on a pooled connection reads another company's tables, and there's no policy as a second guard. Neon "generally" advises against it for SaaS. | Strongest: a query can only reach the database its connection names. A project gives what Neon calls "instance-level isolation", with separate compute and storage. A routing bug (wrong connection for the request) is now the main risk, so the router must be a single, tested place. |
| **Cost per extra company** | A few rows (19.7). One compute for everyone. | A set of tables. Thousands of schemas strain the catalog. | A database, often with its own compute. Neon's idle projects scale to zero, but each still bills storage. Free plan: 100 projects, 1 GB per project, 20 GB across the account, 100 CU-hours per project per month. Each database also needs its own Hyperdrive config (Cloudflare allows 10 per account). |
| **Migrations** | One run. | The same migration once per schema: drift happens if one fails. | The same migration once per database, so it needs a script that runs across every tenant database, stops on failure and records each database's version (practice question 6). Neon's example warns that `drizzle-kit push --force` also approves destructive changes; we keep numbered, add-only SQL files. |
| **Noisy neighbours** | One company's heavy import slows everyone. Contained with per-company rate limits and quotas (18.12, rule 5), and by moving a big company out. | Same as shared: one database, one compute. | Per-project compute means one tenant's spike "doesn't affect others" (Neon). A database on a shared branch does **not** get this: it shares compute. |
| **Backups and restore** | A restore or point-in-time recovery rolls back **every** company. A per-company export has to go through the reader role with the company set (19.10, 19.11), never a whole-database dump. | A whole-schema copy or drop is possible, but Neon notes it limits point-in-time recovery. | A per-company restore or PITR touches only that company. A per-company export or deletion is a copy or drop of the whole unit (19.7). Neon's history window is set per project (Free: 6 hours; Launch: up to 7 days; Scale: up to 30 days). |
| **Compliance and residency** | Harder to argue as companies grow: data is mixed in one place and one region, and proof rests on RLS tests. Fine for most small customers. | Little gain over shared tables: same database and region. | Easiest to argue: each project lives in a chosen region, with its own credentials, restore and deletion. This is what contracts asking for data in one country or a separate database mean (19.7). |
| **Operations** | Simplest: one connection, one Hyperdrive config, one migration run. | Many schemas to manage with no cost or safety benefit. | The most work: one Hyperdrive config, one migration target and monitoring for each database, plus a tenant catalog to route by. |

**Where the sources disagree.** Neon's guide recommends a project per tenant "if possible" and treats shared schema as a starting point. The book starts every company in shared tables and moves one out only for a reason you can write down: a contract requiring its data in one place or country, a size that would slow others, or its own backup schedule (19.7). For a product with many small distributors on a free or cheap plan, Neon's default would mean a project, a Hyperdrive config and a migration run per small customer, and Cloudflare's 10 Hyperdrive configs per account rule that out at Stockroom's size. So we follow the book, and use Neon's silo model only where a customer pays for it or a contract requires it.

## Decision

1. **Shared tier (default, most companies): shared schema with row-level security.** This is what step 6 built: shared Neon tables on the `step-11` branch, `org_id` on every business row and in every key, RLS forced with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, the company set per transaction with `set_config(..., $1, true)` through one helper, the `stockroom_app` connector role without `BYPASSRLS`, and Hyperdrive caching off. Noisy neighbours are handled with per-company limits from step 11 on.
2. **Enterprise tier: a dedicated Neon database for each company that needs it.** The retailer gets its own database, reached through its own Hyperdrive config (caching off), with the **same numbered migrations and the same RLS policies**. Keeping RLS inside the dedicated database means a routing bug can't put another company's rows in front of a tool, and the tools don't change. Moving a company to this tier is a contract decision (residency, size, own backup schedule), recorded here when it happens.
3. **Never a schema per tenant.** It adds a failure mode (`search_path` on a pooled connection) without the isolation, restore or compliance benefits of a separate database.
4. **Tools never know the tier.** One tenant router turns the request's tenant context into a database client: the shared Hyperdrive config for shared-tier companies, or that company's own config for enterprise companies. A `tenants` table records each company's `tier` and Hyperdrive binding name. Migrations run across every tenant database from one npm script.

### Where the enterprise database lives (my Neon project is at its 10-branch limit)

The dedicated database is **a separate free Neon project**, not a branch of the bootcamp project, so no new branch is needed and nothing has to be deleted:

- Create a project such as `stockroom-enterprise-retailer` in the Neon console (Free plan: up to 100 projects; its own compute, 1 GB storage and 6-hour restore window). Pick the region the contract names, or the same region as the main project for the bootcamp.
- It comes with its own `main` branch and `neondb` database. Use that as the retailer's database: run the same `db/migrations/` against it with `MIGRATION_DATABASE_URL` pointing at it (the owner role, direct string), which also creates the `stockroom_app` role with SQL. Never use a console-created role, because those can inherit `BYPASSRLS`.
- Set a password for `stockroom_app` there, then create a second Hyperdrive config, e.g. `learn-mcp-step-11-enterprise`, with `--caching-disabled`, and bind it in `wrangler.jsonc` under its own binding name (e.g. `HYPERDRIVE_ENTERPRISE`).
- For tests, the dedicated tier gets its own throwaway database inside the existing empty `step-11-test` branch (the test setup already creates one database per run), so tests need no new branch or project either.
- Cost to watch: the 20 GB storage cap is account-wide across projects, and the Hyperdrive limit is 10 configs per Cloudflare account. Each step's configs count, so check `wrangler hyperdrive list` before creating one.

A second database on the `step-11` branch (`CREATE DATABASE retailer`) would also avoid a new branch, but it shares that branch's compute, region and restore history. It would show the routing but not the isolation an enterprise contract asks for, so we don't use it.

### Limits we accept

- The `app.tenant_id` setting is not proof of identity: any code holding the connector password can set any company (19.10). The real boundary is the token check and the single place that sets the company.
- A shared-tier restore rolls back every shared company together.
- Timing side channels are not tested.

## Where the server touches company data

Read from the step 6 code copied into this folder. **Today:** `src/index.ts` checks the token with `requireMcpAuth` (signature, issuer, audience, expiry). `resolveIdentity()` (`src/identity.ts`) takes `userId` from `sub` and `orgId` from the `org_id` claim, then re-reads the role from D1 `member` on **every** request (no row means 403). `createServer({ identity })` hands that to every handler. Every Neon call goes through `forTenant()` (`src/db.ts`), which runs one transaction with `set_config('app.tenant_id', $1, true)`. There is **no tier, no tenants table, no KV binding and no `requestId`** yet.

| # | Where | What company data | How it gets the tenant today | Plan |
| --- | --- | --- | --- | --- |
| 1 | Token check, `src/index.ts` → `resolveIdentity` | `org_id` claim; D1 `member` role | Token + D1 per request | Becomes `resolveTenant()` in a new `src/tenant.ts`, returning `{ orgId, userId, role, placement, requestId }`; the tier and database are filled in by the tenant router on the request's first database call (see "What was built") |
| 2 | Company picker and token claims, `src/auth.ts` (`shouldRedirect`, `consentReferenceId`, `customAccessTokenClaims`), `src/pages.ts` `chooseCompanyPage` | Memberships, active org, `org_id` written into the token | Re-checked against D1 memberships at token issue | Keep. Add a test that a refresh after removal is refused, and make removal delete that user's refresh tokens and consent for that company (F9 item 15) |
| 3 | `whoami` (`server.ts`) | userId, orgId, role | `identity` | Add `tier`. Make its empty input `.strict()` so a planted `org_id` argument is refused, not just stripped |
| 4 | `describe_schema`, resource `schema://sales` | Postgres catalog only | `forTenant(identity, …)` | Go through the router, so a dedicated company reads its own database's catalog. The resource keeps `cacheScope: "public"` because every tenant database has the same migrations; a migration-drift check (prompt 4) keeps that true |
| 5 | `answer_business_question`, `get_sales_summary`, `compare_designs` | Orders, items, products, customers, `staging.flat_sales` | `forTenant` + `org_id = $1` | Same functions, called through the router's `forTenant(ctx, …)`; no change inside the query code |
| 6 | `list_orders` | Orders; **the paging cursor** | `forTenant` + `org_id = $1`; the cursor is base64 `{d, id, f}` with **no company or user** | Bind the cursor to `orgId` and `userId` and refuse a mismatch with "start again from page one" (18.12, rule 4) |
| 7 | `create_order` | Writes `orders`, `order_items`, `order_counters`; `created_by = userId` | Read-write `forTenant`; RLS `WITH CHECK` | Through the router, so an enterprise order lands in the enterprise database. Errors are already identical for "missing" and "another company's" names |
| 8 | `list_company_members` | D1 `member` + `user` (names, emails) | Hand-written `WHERE organizationId = identity.orgId` (D1 has no RLS); admin check in the handler | Move the D1 queries into one module that takes the tenant context. Make the input `.strict()` |
| 9 | Prompt `review_sales` | None (text only) | Not needed | Left as it is: it reads no data, so it needs no tenant context. The cross-tenant suite checks it returns nothing of another company's |
| 10 | Workers KV | **None yet** | — | Prompt 5 adds a `SETTINGS` KV namespace (`learn-mcp-step-11-settings`); every key built with `tenantKey(ctx, "settings")` → `org:<orgId>:settings` |
| 11 | Logs (`db.ts`, `server.ts` `console.error`) | Error codes only, no identifiers | — | Keep. Any new log line uses `orgId` and `requestId` fields from the context, never rows, SQL, tokens or connection strings (19.10). The per-call log line itself is step 17's work |
| 12 | Module-level state (`handler`, `protectedMcp`, `getAuth()` instance, CIMD cache) | None tenant-specific | — | Keep. A test asserts no tenant value is held between requests |
| 13 | Scripts (`migrate.ts`, `seed.ts`, `run-sql.ts`) | All companies, as the owner role | One `MIGRATION_DATABASE_URL`; seed sets `app.tenant_id` per company | Prompt 4: `npm run db:migrate:all` runs the same files against every tenant database |
| 14 | New in prompts 4–5: `tenants` table, `company_settings`, `invite_member`, `remove_member`, `list_my_companies`, `get/update_company_settings` | Tier, settings, memberships, invitations | — | All take the context from `resolveTenant()`; none accepts an `org_id` or `user_id` |

## Implementation plan (README prompts 3, 4, 5, 7 and 8; prompt 6, optional SSO, skipped)

Each stage ends with `npm run typecheck` and `npm test` green, so you can review and commit stage by stage in GitHub Desktop.

### Prompt 3: one tenant context per request

- **3a. Tenant module.** Create `src/tenant.ts` with `TenantContext { orgId, userId, role, tier, requestId }`. `resolveTenant(env, claims)` absorbs `resolveIdentity`: it keeps the D1 membership and role check, adds `requestId = crypto.randomUUID()`, and sets `tier: "shared"` until prompt 4. `src/index.ts` and `src/handler.ts` pass the context, and `createServer`, `registerResources` and `registerPrompts` take it. `identity.ts` is folded in, and the existing tests still pass.
- **3b. Helpers.** Add `tenantKey(ctx, ...parts)` (refuses empty parts or `:` inside a part), `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>` (and a company-wide variant), and `TenantEnvelope { orgId, userId, requestId }` with `envelopeFrom(ctx)`. Unit tests in `test/tenant.test.ts`.
- **3c. Inputs.** Make every tool input `.strict()`, including `whoami` and `list_company_members`. Add a test that walks `tools/list` and fails if any input schema has a property named like `org`, `company`, `tenant` or `user_id`.
- **3d. Negative tests.** A removed member's token (403 on the next call), a demoted admin calling `list_company_members` (403), and a tool argument naming another company (refused). Most already exist in `mcp-auth.test.ts` and `isolation.test.ts`, so move them to `test/tenancy/` in prompt 7 rather than duplicate them.

### Prompt 4: route shared and dedicated tenants

- **4a. Catalog.** Migration `0008_tenants.sql` adds `public.tenants (org_id text PK, tier text CHECK (tier IN ('shared','dedicated')), hyperdrive_binding text NULL, CHECK (tier = 'shared') = (hyperdrive_binding IS NULL))`. RLS is forced with the same `tenant_isolation` policy, so the connector can read only its own company's row, and `stockroom_app` gets `SELECT` only. A company with no row is shared-tier (new sign-ups get a personal company automatically), and an enterprise company is onboarded by an operator script that writes its row **before** anyone joins. The table lives in the shared database, which doubles as the catalog; D1 stays auth-only.
- **4b. Router.** `src/tenant-db.ts` exports `forTenant(ctx, fn, options)`. It looks up the tier once per request in `resolveTenant` (one read in the shared database), then picks `env.HYPERDRIVE` or `env[ctx.binding]` from an allow-list of binding names known to `wrangler.jsonc`, never a free string. It still opens one transaction with `set_config(..., true)`. Tools import only this; `src/db.ts` keeps the `pg` code and is imported only by the router. The binding is checked against the allow-list, and an unknown one fails closed.
- **4c. The dedicated database (you do this by hand).** Create a new free Neon project, e.g. `stockroom-enterprise-retailer`, so no branch is needed in the bootcamp project. Run the Neon migrations against it as the owner, which creates `stockroom_app` with SQL, set that role's password, and create Hyperdrive config `learn-mcp-step-11-enterprise` with `--caching-disabled`. Then add a `HYPERDRIVE_ENTERPRISE` entry to `wrangler.jsonc` (id only). On 2026-12-08 the account had at most 3 of Cloudflare's 10 Hyperdrive configs, so there's room.
- **4d. Migrations across tenants.** `scripts/migrate-all.ts` with `npm run db:migrate:all` reads a git-ignored `tenants.local.json` (`[{ name, urlEnv }]` naming variables in `.env`, never strings in the file), runs `applyMigrations()` against each database in turn, stops at the first failure and prints each database's last version. `--dry-run` reports pending files per database. A test applies the migrations to two scratch databases and checks both reach the same version.
- **4e. Tests.** In `vitest.config.ts`, a second scratch database in `step-11-test` is bound as `HYPERDRIVE_ENTERPRISE`. `global-setup.ts` migrates both. Tests prove that a dedicated company's queries reach only the second database and a shared company's only the first, using owner counts in each.

### Prompt 5: company settings, members and switching

- **5a. Settings.** Migration `0009_company_settings.sql` adds `company_settings (org_id PK, currency char(3), fiscal_year_start smallint 1–12, sales_threshold numeric ≥ 0, updated_at, updated_by)` with forced RLS. `stockroom_app` gets `SELECT, INSERT, UPDATE`. It is applied to every tenant database through `db:migrate:all`. A missing row returns documented defaults, which is what a new company starts with.
- **5b. KV.** Create namespace `learn-mcp-step-11-settings` and bind it as `SETTINGS`. `get_company_settings` reads `tenantKey(ctx, "settings")` first, then Neon, then writes the KV entry with a TTL. Admin-only `update_company_settings` writes Neon, then **deletes** the KV key. KV can be up to 60 seconds stale in other locations, which is fine for these settings.
- **5c. `list_my_companies`** (read-only) lists the caller's memberships from D1, marks which one this connection speaks for, and says to reconnect to work in another. It has no inputs.
- **5d. `invite_member` / `remove_member`** (admin only, `destructiveHint: true` on remove). Both write through Better Auth's database adapter (`(await getAuth().$context).adapter`) inside a module that takes the tenant context, and check the caller's admin role themselves:
  - `invite_member` creates an `invitation` row (email, role, 48-hour expiry) for the caller's company and returns the accept link `/invitations/<id>`.
  - A new signed-in page there accepts only for a user whose email matches **and is verified**. **Open point:** email-and-password sign-ups here are never verified, because the server sends no email, so decide in prompt 5 how a test user becomes verified (for example, an operator script). That limit goes in this file.
  - `remove_member` deletes the `member` row and that user's `oauthRefreshToken` and `oauthConsent` rows for the company. Their next call fails in `resolveTenant`. It refuses removing the last admin, and refuses removing yourself.
  - Members get a clear 403-style error naming the role needed.

### Prompt 7: prove isolation

- **7a. Fixtures.** `test/tenancy/fixtures.ts` sets up company A (shared, seeded with marker rows) and company B (dedicated, seeded in the enterprise scratch database), with an admin and a member in each and one user in both.
- **7b. Attacks, every one of which must fail.** As A, try to reach B:
  - guessed order IDs (`list_orders` filters and `create_order` names);
  - B's resource URIs;
  - B's KV key (A's `get_company_settings` never returns B's, and a key built for B is unreachable from A's context);
  - a `list_orders` cursor taken from B;
  - extra `org_id` / `user_id` arguments on every tool;
  - a hand-crafted company pick or `set-active` for a company the user doesn't belong to;
  - a token with a tampered `org_id`;
  - access after removal, and a refresh after removal;
  - admin tools after demotion;
  - 100 interleaved concurrent pairs, A and B.
- **7c. RLS with the `WHERE` removed.** A test-only query without `org_id = $1`, run through the router for A, must still see only A's rows in both databases.
- **7d. Planted bugs.** On a throwaway branch of your fork (never committed to `main`), plant three bugs and record that each fails the suite: the tenant read from a tool argument, the router ignoring the tier, and a cursor not bound to the company. Record the results in **Cross-tenant test results** below.

### Prompt 8: deploy and test (only when you say "deploy")

- Before deploying:
  - `npx wrangler secret put BETTER_AUTH_SECRET`;
  - `npm run db:migrate:all` against `step-11` and the enterprise project;
  - the KV namespace and the enterprise Hyperdrive config are in `wrangler.jsonc`;
  - the enterprise company's `tenants` row is written by the operator script.
- Then `npm run deploy` and the cross-client prompts from the README: two users in different companies, a member refused on settings, an admin allowed, a reconnect to switch company, another company's order by ID refused, and a two-company user picking each in turn on the deployed URL (the picker-loop check).
- **Confirming which database served a company:** `whoami` shows `tier`, and after `create_order` as each company, run `npm run db:sql` as the owner on `step-11` and on the enterprise project to see each order exists in exactly one of them.

## What was built

Prompts 3, 4, 5 and 7 of the step README, in that order (prompt 6, optional SSO, skipped). Where the build differs from the plan above, this section wins.

- **Tenant module** (`src/tenant.ts`, replacing `identity.ts`). `resolveTenant()` runs once per `/mcp` request: user and company from the verified token, role from D1 `member` on every request, a fresh `requestId`, and an empty placement slot. Helpers: `tenantKey()`, `tenantObjectName()`, `companyObjectName()`, `TenantEnvelope` with `envelopeFrom()` and a strict Zod schema. Every tool input is `.strict()`.
- **Tenant router** (`src/tenant-router.ts`, `src/tenant-databases.ts`, `src/db.ts`). **Changed from the plan:** the plan read the catalog eagerly on every request, on its own connection. That added a whole extra Neon connection to every call. Two paging tests timed out on it, and in production it would add several round trips per call. Now `forTenant()` reads the company's catalog row on the request's *first* database call, inside that call's own transaction on the shared database:
  - A shared-tier company pays one extra query and no extra connection.
  - A dedicated company's work then moves to its own database.
  - Calls that touch no database (tool lists, prompts) pay nothing.
  - The answer is kept on the request's context, so it is still resolved once per request. A tier change applies from the next request.
  - It fails closed: a catalog row naming a binding outside the allow-list, or one missing from `wrangler.jsonc`, refuses every tool with "This company's own database is not set up". It never falls back to the shared database.
- **Catalog and migrations.** `0008_tenants.sql` (RLS forced; the connector may only `SELECT` its own row) and `0009_company_settings.sql` (RLS forced; `SELECT, INSERT, UPDATE`). `npm run db:migrate:all` migrates the shared database and every `MIGRATION_DATABASE_URL_<NAME>` in `.env`, in order, stops at the first failure, and fails if the databases end at different versions. `npm run tenant:set` puts a company on a tier, and refuses a company that already has shared rows. `npm run db:seed -- --database enterprise` seeds the dedicated database.
- **Company tools:**
  - `list_my_companies`
  - `get_company_settings` (Neon, cached in KV under `org:<orgId>:settings` for 300 s)
  - `update_company_settings` (admin only; deletes the cache key after the write commits)
  - `invite_member` (admin only; returns an accept link)
  - `remove_member` (admin only, `destructiveHint: true`). It deletes the member, their refresh tokens and consents for the company, and their sessions' active-company pointer. It refuses removing yourself or the last admin, and gives the same answer for an unknown email and another company's member.
- **Paging cursor.** `list_orders` cursors now carry the company and user they were made for. A cursor from another company, or from a colleague, is refused with "start again from page one" (18.12, rule 4).

### Invitations: the limit we accept

The server sends no email. An invitation is accepted on `/invitations/<id>` by a signed-in user whose email **matches** it **and is verified** (`requireEmailVerificationOnInvitation: true`, checked by Better Auth on the server). Email-and-password sign-ups are never verified here, so until an email sender is added, the operator confirms the invitee's address another way (a call, the client's staff list) and runs `npm run admin:verify-email -- --email <address>`. This means:

- Accepting an invitation is only as strong as the operator's check of the address.
- The admin must send the link themselves.
- The organization plugin's own browser endpoints (for example `/organization/remove-member`) are still open to a signed-in admin's browser session. Those use the plugin's own role checks, but don't delete the removed person's refresh tokens. The connector's `remove_member` does. Locking those endpoints down is for step 16.

## Cross-tenant test results

Recorded on 2026-12-08 against the `step-07-test` Neon branch, in step 7.

**Suites.** `test/tenancy/` has 57 tests in 6 files (helpers, tenant context, router, migrate-all, company tools, cross-tenant), and the cross-tenant file has 16 of them. They cover:

- every tool, resource and prompt called by company A while company B has data on both tiers
- an argument naming B passed to every tool
- B's `list_orders` cursor replayed by A
- B's settings cache entry
- removal and demotion taking effect on the next call
- 100 interleaved calls from A and B
- row-level security holding even when a query leaves out its company filter

**Planted bugs.** Each bug was planted alone by a script, then `npx vitest run test/tenancy` was run, then the file was restored from a backup. Nothing was committed, and `src/` was checked clean afterwards.

| # | Planted bug | Failing tests | Caught by |
| --- | --- | --- | --- |
| 1 | The router ignores the tier (every company goes to the shared database) | 9 of 57 | router (5), cross-tenant (4: cursor, removal on both tiers, interleaved calls, own-database rows) |
| 2 | `list_orders` cursor not bound to company and user | 1 | cross-tenant: refuses a cursor that B was given |
| 3 | The member list loses its company filter (`OR 1 = 1`) | 1 | cross-tenant: sees nothing of B's through every read tool |
| 4 | The settings cache key leaves out the company | 3 | company-tools (2), cross-tenant: B's cache entry is B's alone |
| 5 | `whoami` accepts an `org_id` argument | 3 | tenant-context (2), cross-tenant: refuses an argument naming B |

Bug 3 matters most here. D1 has no row-level security, so for member data the test is the only check.

**An existing test fixed along the way.** The step 6 data-matrix test's resource read sent no URI header, so it passed while checking an error message, not real content. It now sends the header and checks the resource's real content.

## Step 8: search by meaning under the same rules

Step 8 adds company data in three places, and each follows the rules above:

| Where | What company data | How it gets the tenant |
| --- | --- | --- |
| `policy_documents`, `policy_passages` (migration 0010) | Each company's policy rules and their 1,024-number embeddings | `org_id` in every key (passages point at `(org_id, document_id)`), forced row-level security with `USING` and `WITH CHECK`, no TRUNCATE for anyone; the connector may only read, add, bump and replace |
| `products.description`, `description_embedding` | Product descriptions and their embeddings | The existing `products` row and its policy (0007) |
| `search_sales_policy`, `find_products`, `add_policy_document` | Searches and writes | `forTenant(tenant, …)` with the company from the verified token, and `org_id = $n` in every query; no input names a company or a user (the schemas are strict) |

- **Both tiers.** 0010 runs on every tenant database (`npm run db:migrate:all`), so a dedicated company's passages live in its own database, and `npm run embed -- --database enterprise` loads them there. The router picks the database; the tools don't know which one they use.
- **The model in every row.** Each vector records the model that made it, and each search compares only vectors from the model it embedded the question with, so test vectors and bge-m3 vectors can never be ranked together.
- **Workers AI sees text, never a company.** The question or the rule is sent to bge-m3 alone. The company is applied only in Postgres.
- **Proof.** `test/policy-search.test.ts` gives two shared companies and one dedicated company their own marker rule and checks that each finds only its own, for every question in the set; that row-level security hides another shared company's passages even from a query that asks for them; and that a dedicated company's passages exist only in its own database. `test/query-org-filter.test.ts` runs the search queries with row-level security out of the way, against a planted passage of another company that would rank first without the `org_id` filter.

## Step 11 note: the enterprise database is shared with step 10

The Cloudflare account reached the free plan's limit of 10 Hyperdrive configs, so step 11 has no `learn-mcp-step-11-enterprise`. Its `HYPERDRIVE_ENTERPRISE` binding uses step 10's config, `learn-mcp-step-10-enterprise` (caching off), which reaches the enterprise project's `step-10` branch. The two steps share that database. This is safe because step 11's only new migration, `0013_order_draft_id`, is additive (a nullable `orders.draft_id` column and a partial unique index) and step 10's code never touches them. The shared tier is not affected: it uses step 11's own `learn-mcp-step-11` config on the main project's `step-11` branch.

## Step 12: background imports

Bulk imports run in the queue consumer, long after the request that started them, so the company can't come from a token there. Every queue message carries the step 7 tenant envelope (`orgId`, `userId`, `requestId`) from the verified request. For every batch, the consumer:

1. reads the import in Neon through `forTenant` with the envelope's company, so row-level security shows no other company's import, and the import must also have been started by the envelope's user;
2. re-reads that user's membership and role in D1 (`currentRole`), and refuses the rest of the import if they were removed or are no longer an admin;
3. writes orders through the same tenant router, so a dedicated company's import goes to its own database.

`imports` and `import_rows` carry `org_id` under the same forced row-level security as every business table (migration 0014). `get_import_status` shows an import only to the user who started it or to an admin of the same company. Tested in `test/imports.test.ts` (envelopes naming another company or user, a removal and a demotion mid-import, another company reading the status).

## Step 13: Workflow runs (background work that waits)

A year-end report runs as one instance of the `GenerateSalesReport` Workflow, long after the tool call that started it, and it may wait days for an approval. As with the step 12 queue, there is no token inside the Workflow, so the company comes only from the tenant envelope the tool built from the verified token.

- **Params = the envelope.** Each instance's params are `{ orgId, userId, requestId, year }`, checked by a strict Zod schema; anything more or less ends the run before any step.
- **Tenant-scoped instance ID.** `org-<orgId>-run-<runId>` (`tenantWorkflowId` in `src/tenant.ts`). The Workflow checks that the ID's company is the envelope's company. The tools build the ID from the caller's verified company, so a run code from another company names a different instance and is never addressed.
- **Every step re-checks.** Each step reads the run's record through `forTenant()` with the envelope's company (row-level security plus `org_id = $1`) and a fresh placement slot, so the tenant router sends a dedicated company's work to its own database. The record must have been started by the envelope's user for that year; a mismatch ends the run for good, and its "mark failed" step changes only a record started by that same user.
- **Authority at run time.** Each step re-reads in D1 that the starter is still a member. The publish step also re-reads that the approver is still an admin of the company. If either lost the right, the run ends `refused` with the reason, and nothing is published.
- **Tools refuse other companies' runs.** `get_report_status` and `approve_report` look the run up in the caller's company first. Another company's run, a code that doesn't exist, and (for a plain member) a run someone else started all get the same "not found" answer. Only the starter and the company's admins see a run; only admins may approve.
- **Data.** `reports` (migrations 0015 and 0016) carries `org_id` in its keys (`PRIMARY KEY (org_id, id)`, `UNIQUE (org_id, run_id)`), with forced row-level security (USING and WITH CHECK on `app.tenant_id`), no TRUNCATE, and no DELETE for the connector role. Both migrations ran on every tenant database with `npm run db:migrate:all`.

### Step 13 test results

Run on 2026-12-10 against the step-11-test Neon branch, with the Workflows test helpers:

| Test | Result |
| --- | --- |
| Company B asks for and tries to approve company A's run: the same "not found" as for a code that doesn't exist | Passed |
| A member of company A who didn't start a run can't see it | Passed |
| A run whose envelope names another user, another company, or carries extra params: refused, nothing written in A or B | Passed |
| A member can't approve; an admin can | Passed |
| Approver demoted, approver removed, or starter removed between approval and publish: run `refused`, not published | Passed |
| An approval event that doesn't match the recorded approver: nothing published | Passed |
| `reports` row-level security as the connector role: B sees and changes nothing of A's; WITH CHECK refuses rows for another company; no company set means no rows; no DELETE or TRUNCATE | Passed |
| Earlier cross-tenant suites (`test/tenancy/*`, `data-matrix`, `isolation`, `imports`) | Passed (full suite 410 of 410 after the totals fix, no reruns) |

## Step 14: report tasks (MCP Tasks extension)

`generate_sales_report` returns a Tasks extension task handle (`io.modelcontextprotocol/tasks`) whose ID **is the Workflow instance ID**, `org-<orgId>-run-<runId>`. The extension's methods are implemented by hand in `src/report-tasks.ts` (the SDK has no server-side Tasks runtime). Task state is never kept in the Worker: every call reads the run's row in Neon as the caller's company and, while the run hasn't ended, the Workflow instance's status.

- **Company first.** A task ID is parsed and its company must be the caller's verified company before anything is read; another company's ID never reaches Neon or its Workflow instance. Then the run is looked up in the caller's company (row-level security plus `org_id = $1`).
- **One answer for "not yours".** Another company's task, an unknown task, a malformed ID and (inside the company) a task the caller may not see all get the same JSON-RPC error, `-32602 Failed to retrieve task: Task not found`, from `tasks/get`, `tasks/cancel` and `tasks/update`.
- **Who may do what.** `tasks/get` and `tasks/cancel`: the person who started the task or a company admin. `tasks/update` (answering the size confirmation): only the person who started it, and only while they are still a member, re-read in D1 when the answer arrives.
- **Cancel without Tasks.** `cancel_report` finds the run as the caller's company under row-level security and answers another company's run exactly like an unknown code; inside the company only the starter or an admin may cancel. It shares one cancel helper with `tasks/cancel`. Before cancelling it asks the user to confirm in a form. The sealed `requestState` is bound to the company, user, tool and run, so another user, even an admin of the same company, can't replay someone else's confirmation. Another company is refused before any form is shown.
- **Authority at run time.** A report over 12 months waits in `input_required` (`step.waitForEvent`, one day). If its starter is removed while it waits, the task is cancelled with a reason and its instance terminated: at once when `remove_member` removes them, on the next `tasks/get` or `view_report_progress` when they are removed some other way, and by the Workflow itself (the step that applies the answer re-checks membership) if they are removed after answering.
- **Cancel stops the work.** `tasks/cancel` ends the run in Neon first (every step re-checks the run and writes nothing once it has ended), then terminates the instance. A cancelled run can't be approved, so nothing is published.
- **Envelope.** The Workflow's params stay the tenant envelope plus `year`, and from step 14 optional `months` and `askToConfirm`; the confirmation event carries `{ userId, requestId, answer }`, checked against the recorded answer and the envelope's user.
- **Data.** Migration `0017_report_tasks` adds nullable or defaulted columns to `reports` and widens its status check (additive, so steps 10 to 13 keep working on the shared branch and enterprise database).

### Step 14 test results

Written in `test/report-tasks.test.ts`; run on 2026-12-11 against the Neon test branch: 38 of 38 passed, including the 7 `cancel_report` tests (see NOTES.md, "Tests").

| Test | Result |
| --- | --- |
| Company B calls `tasks/get`, `tasks/cancel` and `tasks/update` with company A's task ID: the same error as an unknown or malformed ID, and A's task carries on | Passed |
| Inside company A: another member can't see or cancel the task, an admin can see and cancel it, only the starter may answer | Passed |
| Starter removed with `remove_member` while the task waits in `input_required`: cancelled with a reason, run terminated | Passed |
| Starter removed straight from the membership table while it waits: the next `tasks/get` cancels it with a reason | Passed |
| Starter removed after answering, before the Workflow applies it: the run stops instead of reading | Passed |
| `cancel_report` while the run works: Workflow terminated, plain reason recorded, nothing saved, approval refused, a repeat changes nothing | Passed |
| `cancel_report` while the run waits in `input_required`, by a company admin: cancelled, the question withdrawn, a late answer changes nothing | Passed |
| `cancel_report` from company B, and from another member of A: the same answer as an unknown run code, and A's run finishes untouched | Passed |
| `cancel_report` on a finished run (awaiting approval, then published): nothing changes, it says so, and the saved report still publishes | Passed |
| `cancel_report` asks in a form first and changes nothing until the user accepts; the sealed answer replayed by a company admin is refused | Passed |
| `cancel_report` declined: nothing changes and the report carries on to awaiting approval | Passed |
| `cancel_report` from a client without forms: refused with a plain message, and the report carries on | Passed |

## Step 15: events (MCP Events extension)

Two events, `order.created` and `sales.threshold_reached`, written to a transactional outbox (`public.event_outbox`, migration 0018) in the same transaction as the order, and published by a queue consumer (`learn-mcp-step-15-events`, with a dead-letter queue). The extension's methods (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`) are implemented by hand in `src/events-extension.ts`; push (`events/stream`) is not implemented and not advertised.

- **Company from the token only.** Every events method and tool works on the caller's verified company. None takes a company or user ID; `arguments` must be `{}`, and extra fields are refused.
- **Data.** The outbox carries `org_id` and has row-level security forced (USING and WITH CHECK on `app.tenant_id`, failing closed). The connector role may SELECT and INSERT, and UPDATE only the `published_at` column; no DELETE, no TRUNCATE. `events/poll` and `list_recent_events` read it as the caller's company, so a cursor or a query from company B never returns company A's rows.
- **Payloads.** Each event carries its company (`orgId`, the tenant envelope) and a unique `eventId`. Payloads are checked against a strict Zod schema before they are stored: order number, date, customer name, total and line count, or month, total and threshold. No address, city, phone, email or user ID.
- **Subscriptions: one EventHub Durable Object per company**, named `org:<orgId>` with `companyObjectName()` from the verified company. It checks its own name and recorded owner on every call. A user lists, renews and removes only their own subscriptions; another user's, another company's and an unknown `subscription_id` get the same answer.
- **Who may subscribe.** Only company admins may send the company's events to an outside URL (tool and `events/subscribe` both).
- **Authority at delivery time.** Before every delivery and every retry, the publisher re-reads the subscriber's role in D1. A subscriber who was removed or demoted below admin gets nothing, and their subscription is dropped.
- **Queue messages carry the tenant envelope** (`orgId`, `userId`, `requestId`), checked with `TenantEnvelopeSchema`; a malformed message is acknowledged and dropped without touching data.
- **Threshold state per company.** The last threshold sent per month lives in the company's EventHub; the outbox also has a unique `(org_id, dedupe_key)` so the same threshold can't fire twice in a month.
- **Confirmations.** `unsubscribe_event_webhook` uses the same sealed form confirmation as `clear_draft` and `cancel_report`, bound to company, user, tool and subscription; a replay by another user is refused.
- **Shared resources.** The outbox lives in the shared step-11 branch and step 10's enterprise database (migration 0018 is additive). The D1 database is still step 13's (see NOTES.md).

### Step 15 test results

Written in `test/events-outbox.test.ts`, `test/events-delivery.test.ts` and `test/events-tools.test.ts`; full suite run on 2026-12-11 against the Neon test branch: 496 of 496 passed (see NOTES.md, "Tests").

| Test | Result |
| --- | --- |
| Company B reads the outbox (and `events/poll`, `list_recent_events`) and never sees company A's events; the same answer as an unknown company | Passed |
| Company B's webhook subscriber never receives company A's events; B can't see, find or remove A's subscription (the same answer as an unknown ID); A's EventHub refuses calls for company B | Passed |
| A subscriber removed from the company, or demoted to member, gets nothing, and their subscription is dropped | Passed |
| A retried publish skips subscribers that already got the event (duplicate ignored by event ID) | Passed |
| A rolled-back order writes no event; outbox rows for another company are refused; no UPDATE of the payload, no DELETE, no TRUNCATE | Passed |
| `unsubscribe_event_webhook` confirms in a sealed form; a replay by another admin of the same company is refused | Passed |
| No events tool takes a company or user ID; extra `arguments` in `events/poll` are refused | Passed |

## Step 16: security hardening under the same rules

The threat model and every fix are in `SECURITY.md`; this section records only what changed for tenancy.

- **Company still from the token only**, now with a stricter token: issuer, audience (this server's `/mcp` only, so a step 15 token is refused) and expiry are checked twice (`requireMcpAuth`, then `src/token-check.ts`). Scopes (`stockroom:read`, `stockroom:write`) limit what the app may do; the role re-read from D1 limits what the person may do.
- **Confirmations bound to the company.** Every destructive tool's sealed confirmation (form `requestState` or the two-call `confirmation_code`) is an HMAC over company, user, tool, subject and arguments with a 10-minute expiry. Another company's admin, another user, changed arguments, an expired code and a replay are refused. `cancel_report` and `unsubscribe_event_webhook` gained the two-call fallback.
- **Audit log per company** (`public.audit_log`, migration 0019, additive): `org_id` on every row, row-level security forced (USING and WITH CHECK on `app.tenant_id`), INSERT only for the connector role, no TRUNCATE. No arguments or personal data.
- **Rate limit per user per company**: key `org:<orgId>:user:<userId>` (the tenant helper), so one company's calls never use up another's.
- **Background work**: user work re-checks membership and role before each write (unchanged from steps 12 to 15); work with no person runs under a named service identity (`service:import-dlq`, `service:events-publisher`, `service:draft-cleanup`, `src/service-identity.ts`).
- **Untrusted text**: names from the company's records, imports and events stay inside a data fence that the data can't close.
- **Shared resources.** Step 16 binds step 13's D1 database and the step-11 Neon branch (and step 10's enterprise database), like step 15; migration 0019 only adds a table.

### Step 16 test results

Written in `test/security-*.test.ts`; full suite on 2026-12-11: 547 of 548, the one failure fixed and rerun (see NOTES.md, "Tests").

| Test | Result |
| --- | --- |
| Another company's subscription ID, member email and confirmation code get the same answer as unknown ones, and change nothing (`security-crosstenant`) | Passed |
| A company ID or name typed into a field reaches nothing of the other company; `org_id` arguments refused | Passed |
| One company's user using up the rate limit leaves the other company's users untouched | Passed |
| A confirmation code made while admin is refused after demotion | Passed |
| The connector role can't read the audit log, or add a row for another company | Passed |
| A token for step 15, another server or another issuer is refused | Passed |

## Step 20: billing under the same rules, and one exception

**What is the same.** The new company tables (`company_plans`, `checkout_sessions`, `stripe_events`, migration `0020_billing.sql`) carry `org_id`, have row-level security enabled and forced, use the same `tenant_isolation` policy as every other table, and grant TRUNCATE to no role. Billing rows always live in the shared database, also for a company with a dedicated database. The usage meter is a Durable Object named `org:<orgId>` from the verified company. Every plan change runs inside `forTenant()` for the company it belongs to. `public.plans` (the three plans and their prices, no company data) is readable by everyone through `plans_readable` and writable by no one but the owner.

**The exception: `billing_lookup` on `checkout_sessions`.**

- *Why it exists.* Stripe's webhook arrives with no signed-in user, so there is no company to set. Before it can call `forTenant()`, the server must find which company owns the Stripe session or subscription in the event. It must find that from our own record, never from Stripe metadata or anything a client sent. Under the one-policy rule, no transaction without a company can read that record. So `checkout_sessions` has a second policy.
- *What it is.*

  ```sql
  CREATE POLICY billing_lookup ON public.checkout_sessions
    AS PERMISSIVE FOR SELECT TO PUBLIC
    USING (
      coalesce(current_setting('app.billing_lookup', true), '') <> ''
      AND (session_id = current_setting('app.billing_lookup', true)
           OR subscription_id = current_setting('app.billing_lookup', true))
    );
  ```

- *How it is limited.*
  - SELECT only: it can never insert, update or delete.
  - With `app.billing_lookup` unset or empty, it matches nothing.
  - When set, it matches at most one row (both columns are unique), and only on `checkout_sessions`: no other table has it.
  - Only `companyForBillingObject()` in `src/db.ts` sets the value, with `set_config(..., true)`, so it lasts one transaction. It runs in a `BEGIN READ ONLY` transaction that sets no company, and accepts only an ID shaped like `cs_...` or `sub_...`. Architecture rule R2 fails any other file that sets `app.billing_lookup` through `set_config`.
  - The function returns only the company ID, and only when exactly one row matches. The webhook then sets that company with `forTenant()` before changing anything.
- *What it does widen.* Permissive policies are OR-ed together, so inside a transaction where the value is set, that one session row is visible whatever company is set. Code that could run `set_config` with any session ID could learn which company owns that session. That is why the setting is confined to one function by R2. One gap remains: R2 looks for `set_config`. A raw `SET LOCAL app.billing_lookup` elsewhere would not be caught by R2, only by review.
- *How it is tested* (`test/row-level-security.test.ts`).
  - The policy check allows exactly this one extra policy, pinned word for word, and fails on any other extra policy on any company table.
  - Company A, with the setting unset, reads zero of company B's `checkout_sessions` and `company_plans`. That holds even when A asks for B's session or subscription ID directly.
  - With the setting, a transaction sees only the one matching session row, no `company_plans` row, and cannot update it.
- *Status.* It is a deliberate deviation from the one-policy-per-table rule that this bootcamp's own tests enforce. It has not been reviewed by an instructor.
