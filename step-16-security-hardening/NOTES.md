https://learn-mcp-step-16.muhammadaijaz3333.workers.dev/mcp

# Step 16: Security hardening

## How it was built

Copied from step 15 (source and config only), renamed to `learn-mcp-step-16` with its own Worker, KV namespace (`learn-mcp-step-16-settings`), queues (order imports + dead letter, events + dead letter), Workflow (`learn-mcp-step-16-sales-report`) and Durable Object migrations. Built in stages, with tests at each stage:

1. **Threat model**: `SECURITY.md` lists assets, attackers, entry points and 12 ranked risks, each with its fix and the test that proves it.
2. **Tokens and scopes**: issuer, audience (this server's `/mcp` only) and expiry are checked twice (`requireMcpAuth`, then `src/token-check.ts`). The scopes are `stockroom:read` and `stockroom:write`, checked per tool by the SDK's `requireScopes` (403 `insufficient_scope`), and the role re-read from D1 is the second guard.
3. **Confirmations**: every destructive tool uses a sealed HMAC code bound to company, user, tool, subject, arguments and a 10-minute expiry, through a form or through the two-call fallback. Used codes are recorded, so they can't be replayed. `cancel_report` and `unsubscribe_event_webhook` gained the fallback.
4. **Input and output**: names refuse control characters, data fences can't be closed from inside, and work with no person behind it runs under named service identities. `sample-injection.csv` is for the demo.
5. **Secrets, limits, audit**: a per-user tool-call rate limit (rate limiting binding, 120/min, 429 with `Retry-After`) and an audit log (migration 0019, additive, forced row-level security, insert-only for the connector role, no personal data).
6. **Proof**: `test/security-*.test.ts`, one or more tests per risk in `SECURITY.md`.

**Shared D1 deviation:** the free plan allows 10 D1 databases and all are used by steps 4 to 13, so step 16 binds step 13's database on a colleague's advice, with additive changes only. `BETTER_AUTH_SECRET` is the same value as in steps 13 to 15. Neon uses the step-11 branch and step 10's enterprise database through the existing Hyperdrive configs, and migration 0019 only adds a table.

## Tests and results

| Stage | New tests | Regression run |
| --- | --- | --- |
| 2 Tokens and scopes | `security-tokens` 10/10 | 9 files passed; `report-tasks` 38/38 run in parts |
| 3 Confirmations | `security-confirmations` 9/9 | 2 expectation updates, then all passed |
| 4 Input, background, injection | `security-injection` 3, `security-input` 12, `security-background` 2: 17/17 | 15 files, 209/209 |
| 5 Secrets, limits, audit | `security-audit` 6, `security-secrets` 3, plus connector-role, RLS, migrate: 40 (1 fixed) | 20 files, 223/223 |
| 6 Cross-tenant | `security-crosstenant` 6/6 (1 fixed) | |
| Full suite (once) | 48 files: 547 of 548 passed | |

The one failure the full suite found: `security-audit` "records a tool call". The test read audit rows as the owner role, which bypasses row-level security, without filtering by company. And other files sharing the module could write real audit rows after this file turned the capture off. The fix filters by company and turns the capture back on after the file. The file then passed alone (6/6) and with its neighbours (22/22). A second full run was stopped on request, so the fix has not been through a full-suite run.

## Problems hit

- A pre-flight run failed in 20 tests with `ENOTFOUND` on the Neon host (the network was briefly down). The same files passed when rerun one at a time.
- `report-tasks.test.ts` sometimes crashes the test worker when the whole file runs (this happens in step 15 too), so it was run in parts during the stages. It passed in the full suite.
- A fence regex missed `< /business-data>` (a space before the slash). A unit test caught it.

## What is only proven by tests, not live

- Expired, replayed, cross-company and changed-argument confirmation codes; tokens for another audience, issuer or step; scope 403s.
- Stale authority mid-run (imports, Workflow, tasks, events) and the dead-letter service identity.
- The 429 rate limit and the audit rows (the live limiter counts per Cloudflare location).
- No secret or token in results or logs (tested with a test-only sentinel).

Checked live: 401 on unsigned `/mcp` with the scope challenge, 200 on both metadata endpoints with `scopes_supported`, and steps 13 to 15 still answering.

Practice:

**What I learned**: A confirmation must be bound to the exact company, user, tool and arguments, or it can be reused or borrowed. Text from imports is data, not instructions.
**What was hard and how I got past it**:he full test suite failed once in a way the smaller runs never showed. The audit test read rows from other companies, because the owner role bypasses row-level security. I found it by running the file alone (it passed), then fixed the query to filter by company.
**What I will learn next on my own**:How to test the deployed server live for the things only tests prove now: the 429 rate limit, audit rows in production and expired confirmation codes.


