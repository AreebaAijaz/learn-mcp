https://learn-mcp-step-18.muhammadaijaz3333.workers.dev/mcp

# Step 18: Deploy and test

Project defence:

## How it was built

Copied from step 17 (source and config only; not `NOTES.md`, `evals/manual-results.md` or the screenshots), renamed to `learn-mcp-step-18`. No tool name, description, schema or annotation changed. Still on `wrangler.jsonc`, like steps 13 to 17: the move to `cloudflare.config.ts` and `cf deploy --mode` is left for a later step, so this step uses **Wrangler environments** instead of `cf` modes.

1. **Environments** (`wrangler.jsonc`). The top level is **production**, Worker `learn-mcp-step-18`; `env.staging` is **staging**, Worker `learn-mcp-step-18-staging`. Each has its own KV namespace (`learn-mcp-step-18-settings` / `learn-mcp-step-18-staging-settings`), its own queues and dead-letter queues (`learn-mcp-step-18-order-imports`, `-events` and `learn-mcp-step-18-staging-order-imports`, `-staging-events`, each with a `-dlq`), its own Workflow (`learn-mcp-step-18-sales-report` / `learn-mcp-step-18-staging-sales-report`), its own rate-limit namespace (1018 / 2018) and its own `BETTER_AUTH_URL`. Durable Objects belong to the Worker that defines them, so staging's `UserState` and `EventHub` objects are separate from production's. The only source change: `src/import-consumer.ts` and `src/event-publisher.ts` also accept the staging queue names, because the consumer routes by queue name.
2. **Scripts.** `npm run deploy:staging`, `npm run deploy:production` (`wrangler deploy --env=""`), `npm run check:release` (architecture check + typecheck), `npm run versions:staging`, `npm run rollback:staging`, and `scripts/smoke-check.sh <base url>` (unsigned `/mcp` 401 with the scope challenge, both metadata endpoints 200).
3. **Secrets.** No secret is in any committed file. `BETTER_AUTH_SECRET` is set on each Worker separately, with the same value as steps 13 to 17 (they share the D1 database, whose signing keys are encrypted with it), copied by a local script from step 17's `.dev.vars` into `wrangler secret put`, never printed.
4. **Custom domain: none.** I don't own a domain. A commented example of where it would go (`routes` with `custom_domain: true`, and `BETTER_AUTH_URL` changed to match) is in `wrangler.jsonc`. Both Workers use their `workers.dev` URLs.
5. **CI/CD** (`.github/workflows/step-18-ci.yml`, a new file built from step 17's; `step-17-ci.yml` is unchanged because step 17 is still graded). Every push and pull request: the architecture check, typecheck and full tests, and the isolation suite as its own job. A push to `main` that changes this step: deploy staging (after both pass) and smoke-check it. Production: only from **Run workflow** (`workflow_dispatch`) on `main`, after the tests, the isolation suite and the eval gate pass, in the GitHub Environment `production` (the required reviewer is the manual approval), then a smoke check. Deploy jobs skip with a notice if `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` is missing. The eval gate runs `npm run evals` against staging when `ANTHROPIC_API_KEY` exists and blocks the release if the pass rate is below `evals/release-gate.json` (0.93, from step 17's manual 29 of 30); without the key it skips with a notice.
6. **Docs.** `TEST-PLAN.md` (24 checks, all 35 tools and 4 widgets, one column per client) and `RELEASE.md` (versioning, changelog, gradual rollout, rollback, what to watch for an hour, migration order).

## Deployments

| Environment | Worker URL | Version ID (live now) |
| --- | --- | --- |
| Production | https://learn-mcp-step-18.muhammadaijaz3333.workers.dev/mcp | `c93195c0-f6dc-45fb-86ee-2d0a7dcefc1c` (code deployed as `0c83ad5d-60f6-414b-8fdf-4a1238f1ebe1`, then the secret was added) |
| Staging | https://learn-mcp-step-18-staging.muhammadaijaz3333.workers.dev/mcp | `3ecef697-0801-4381-88c3-5bd2e691e93b` (after the rollback practice) |

Both pass `scripts/smoke-check.sh`: unsigned `/mcp` returns 401 with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp", scope="stockroom:read stockroom:write"`; `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server` return 200. Steps 13 to 17 still answer (401 unsigned, both metadata endpoints 200; steps 13 to 15 predate the scope challenge, so their 401 has no `scope=`).

## Rollback practice (staging only)

1. First staging deploy: `a08e7731-b336-4e48-bdf7-ff54bab403c5` (code only, no secret yet).
2. Secret added: `3ecef697-0801-4381-88c3-5bd2e691e93b`. Smoke check passed. This is the "first" good version.
3. Second deploy: `415102a2-72b5-4233-8215-bf094d6a1433`. Smoke check passed.
4. `npx wrangler rollback 3ecef697-0801-4381-88c3-5bd2e691e93b --env staging --message "Step 18 rollback practice"`: "Worker Version 3ecef697… has been deployed to 100% of traffic". Smoke check passed again.

I rolled back to the version with the secret, not to `a08e7731`, because a rollback restores a version's secrets too, and that version had no `BETTER_AUTH_SECRET`. Both deploys had the same code, so the rollback proves the mechanism only, not recovery from a real bug.

## Shared resources and deviations

- **D1 and Neon are shared between staging and production.** Both environments bind the same D1 database (`learn-mcp-step-13-auth`, shared with steps 13 to 17) and the same Hyperdrive configs (`learn-mcp-step-11` on the Neon step-11 branch, and `learn-mcp-step-10-enterprise`). So users, companies, sign-in data and all business data (orders, settings in Neon, imports, reports, events, audit log) are the same in both. **This does not meet the README's "no tenant data or settings are shared between environments" checklist line.** Why: the free plan's 10 D1 databases, 10 Hyperdrive configs and 10 Neon branches are all used by earlier steps, which must stay live while they are graded; I followed a colleague's advice to reuse them, and only additive migrations are allowed (none in this step). What is separate: KV settings cache, queues and dead-letter queues, the Workflow, Durable Objects, the rate-limit namespace, the Worker and its secret. A write tested on staging is a real write to the shared data, so staging tests use a test company.
- **No custom domain** (see above).
- **Eval gate skipped without an API key:** `ANTHROPIC_API_KEY` is not set in GitHub, so the gate will skip with a notice until it is.
- **Wrangler instead of `cf`:** no `cf build` / `cf deploy --prebuilt`; CI builds and deploys in one job (see `RELEASE.md`).
- Tests use the step-11-test Neon branch, as in step 17.

## Releases

- 2026-12-12 · 0.18.0 · First step 18 release: staging and production environments, CI/CD, test plan and release checklist. No migration. Production `c93195c0-f6dc-45fb-86ee-2d0a7dcefc1c`.

## What is only proven by tests or not run

- **Isolation suite: passed locally**, 4 files, 47 of 47 tests (274 seconds), on the step-11-test branch (`TEST_DATABASE_URL` passed in from step 17's `.dev.vars`, never printed). It ran against the code, not against the staging Worker: no cross-tenant test calls a deployed URL. CI runs it again on every push.
- **Full test suite not run** (code unchanged from step 17; CI runs it on push).
- **`npm run evals` not run** (no Anthropic API credits); the eval gate is untested.
- **CI/CD not run yet:** the deploy jobs need `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and production needs the `production` Environment. The YAML was only checked to parse.
- **Staging queues and Workflow not exercised:** no import, event or report has run on staging yet. The consumers accept the staging queue names only by reading the code (no test sends a staging-named batch).
- **Cross-client test plan not run yet** (`TEST-PLAN.md` is empty): no signed-in call has been made to either step 18 Worker.
- **Gradual rollout** (`wrangler versions deploy` with percentages) is documented, not practised.

Practice:

What I learned:
What was hard and how I got past it:
What I will learn next on my own:
