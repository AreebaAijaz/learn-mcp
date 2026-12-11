https://learn-mcp-step-17.muhammadaijaz3333.workers.dev/mcp

# Step 17: Testing, evals and observability

## How it was built

Copied from step 16 (source and config only), renamed to `learn-mcp-step-17` with its own Worker, KV namespace (`learn-mcp-step-17-settings`), queues (order imports + dead letter, events + dead letter), Workflow (`learn-mcp-step-17-sales-report`), Durable Object migrations and rate-limit namespace (1017). Still on `wrangler.jsonc`, like steps 13 to 16: converting with `cf migrate` needs a clean commit first, so that is left for a later step. No tool name, description, schema or annotation changed.

1. **Tests.** The step 16 suite stays. New: `test/observability-log.test.ts` (the tool-call log has only allowed fields, never arguments, results, names, emails, secrets or tokens; unit and over MCP) and `test/node/architecture.node.ts` (runs `scripts/check-architecture.sh` on this step, plants one crossing per rule in a throwaway copy and checks each is caught, and checks a missing folder fails). `npm run test:isolation` runs the cross-tenant files on their own: `security-crosstenant`, `row-level-security`, `tenancy/cross-tenant` and `isolation`.
2. **Evals.** `evals/stockroom-evals.json`: 30 prompts from staff and managers, each with expected tool, acceptable alternatives, key arguments, widget and kind (26 read, 4 write). `npm run evals` (`scripts/run-evals.ts`): part 1 reads `tools/list` from the staging server and checks Claude's tool choice and arguments without running anything; part 2 runs up to 5 read-only prompts through the Claude API's MCP connector. It needs `ANTHROPIC_API_KEY` and `EVAL_MCP_TOKEN` and exits 1 with a clear message if either is missing. `evals/manual-results.md` is the table for the manual pass.
3. **Observability.** `src/guard.ts` (the one place that wraps every tool, with the scope and audit) now logs one JSON line per tool call: `tool`, `userId`, `orgId`, `requestId`, `durationMs`, `outcome`, `errorType`. Workers Logs and traces are on in `wrangler.jsonc`. The installed Workers API has `tracing.enterSpan`, so `src/trace.ts` adds custom spans `db.transaction` (every `forTenant()`), `queue.send` (imports and events) and `workflow.create` (reports). See `OBSERVABILITY.md`.
4. **Architecture.** `ARCHITECTURE.md` has seven rules (R1 to R7), enforced by `scripts/check-architecture.sh`. One rule was adjusted to today's code before it was written down: R2 first flagged `ROLLBACK TO SAVEPOINT` in `src/import-consumer.ts`, which is a savepoint inside `forTenant`'s transaction, not a new transaction, so savepoints are allowed.
5. **CI.** `.github/workflows/step-17-ci.yml` runs on every push to this step: `npm ci`, the architecture check, typecheck and tests in one job, and the isolation suite as a separate named job. It needs the repository secret `TEST_DATABASE_URL` (the step-11-test Neon branch).

## Test results

- Full suite, run once: **Workers runtime 49 files, 555 of 555 passed** (32 minutes, most of it Neon round trips). In the same run the new Node test file failed 11 of 11, because on Windows Node started WSL's `bash.exe` instead of Git Bash. Fixed in the test only; that file then passed alone, 11 of 11. The full suite was not run again.
- Architecture check on the final code: `Architecture check passed: R1 to R7 hold in src/ and widgets/.`
- Typecheck: passed.
- Deployed once (version `be175ac6-b806-4bf8-ba57-8971262efc95`). Unsigned `/mcp` returns 401 with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp", scope="stockroom:read stockroom:write"`; both metadata endpoints return 200; steps 13 to 16 still answer (401 unsigned, metadata 200).

## Architecture check failure

A direct driver import added on purpose to `src/orders.ts` (not committed), then undone:

```text
FAIL [R1] src/orders.ts:1  imports the Postgres driver (pg); only src/db.ts may, through forTenant()
Architecture check FAILED: 1 crossing(s). See ARCHITECTURE.md.
```

Exit code 1. After undoing it the check passed again (exit 0), and `src/orders.ts` is identical to step 16's.

## Shared resources

- **Shared D1 deviation:** the free plan allows 10 D1 databases and all are used by steps 4 to 13, so step 17 binds step 13's database `learn-mcp-step-13-auth` (same `database_id`) on a colleague's advice, with additive changes only. `BETTER_AUTH_SECRET` is the same value as steps 13 to 16 (copied by a local script, never printed).
- Neon: the step-11 branch and step 10's enterprise database, through the existing Hyperdrive configs `learn-mcp-step-11` and `learn-mcp-step-10-enterprise` (the account is at its Hyperdrive and branch limits). Tests use the step-11-test branch. No new migration in this step.

## What is only proven by tests or not run

- `npm run evals` was not run: it needs an Anthropic API key and a staging access token, and costs money per run. No automated eval results yet.
- The manual pass in claude.ai and ChatGPT (`evals/manual-results.md`) is still to do.
- CI has not run yet: it needs the `TEST_DATABASE_URL` secret in GitHub.
- Logs and traces from real Claude and ChatGPT calls have not been looked at yet. The custom spans are proven only by typecheck and by the tests running through them (the test runtime does not export traces).
- Queue consumer and Workflow spans are separate traces from the request that started them; they are joined by `requestId` in the logs.

## Live tests

Tested live in Claude and ChatGPT on 2026-12-11. Manual eval pass (evals/manual-results.md): Claude 29/30, ChatGPT 30/30. E30 failed in Claude (describe_schema chosen instead of compare_designs); no tool descriptions were changed in this step, so the final pass equals the first pass. The 4 write prompts were run with "do not run anything, only name the tool". Workers Logs show one tool_call line per call (tool, duration, outcome, company, user, request ID, no arguments), and a trace of a call shows db.transaction, D1 and rate-limit spans. The automated evals run (npm run evals) was not run: no Claude API credits. CI: the architecture check and typecheck passed; the full tests need the TEST_DATABASE_URL GitHub secret, added on 2026-12-11, and were re-run after that.

CI runs the architecture check, typecheck, a small fast test set and the isolation suite. The full suite (555 tests, ~32 min) runs locally before each tag.

- Full suite: all 555 tests passed locally (about 32 minutes) on this same code; CI runs a smaller fast set plus the isolation suite because GitHub's runner is much slower than my machine.
- ci.png shows the passing CI run (run #3, commit 3d68acb: architecture check, typecheck, fast tests and the tenant isolation suite).


**What I learned**: Tests only prove what they cover, so I need evals to check that the model picks the right tool, one log line per tool call (with no personal data) to see what happened, and an architecture check in CI to keep code from crossing the server's boundaries.
**What was hard and how I got past it**: CI kept timing out because GitHub's runner is about three times slower than my machine; I timed each test file, kept a small fast set plus the isolation suite in CI, and run the full 555 tests locally before each tag.
**What I will learn next on my own**: Running the automated evals through the Claude API once I have credits, and following one request across the queue and Workflow traces, which are not linked yet.
