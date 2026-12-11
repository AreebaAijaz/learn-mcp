https://learn-mcp-step-13.muhammadaijaz3333.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows (NOTES)

Live server: `learn-mcp-step-13` on Cloudflare Workers, version `2c582f69-a2d5-4c3f-a6e4-eb7a43a09268`.

## Testing in Claude and ChatGPT

Screenshots are in this folder:

- **`claude.png` (Claude):** a 2026 report started (run `TA6Y7A43SL`), checked until it was awaiting approval, with the summary (367 orders, PKR 4,329,305.00, 12 customers, 14 products, best month November PKR 433,090.00, top product Basmati Rice 5kg PKR 1,041,250.00, top customer Gulberg Grocers PKR 440,105.00), then approved and published at 2026-12-10 10:07 UTC.
- **`chatgpt.png` (ChatGPT):** a 2026 report started (run `UR2Q6YJPFA`) and checked until it was awaiting approval, with the same totals (PKR 4,329,305.00, 367 orders, 14 products), and not approved. In the same chat, a status check for Claude's run `TA6Y7A43SL` came back "No report run TA6Y7A43SL was found for you in this company". ChatGPT was connected as a different account from Claude, so it could not see that run: the server answers "not found" for another company's run, and for a member's run that someone else started.

## How I built it

- **One Workflow, three tools.** The `GenerateSalesReport` Workflow (`src/report-workflow.ts`) is defined and bound in the same Worker that serves `/mcp` (`wrangler.jsonc` → `workflows`, binding `SALES_REPORT`, name `learn-mcp-step-13-sales-report`) and exported from `src/index.ts`. `start_sales_report` records the run and creates one instance, then answers at once with a short run code (like `K7M2Q9XR4T`). `get_report_status` shows the status, the current step, and once computed a short summary. `approve_report` (admins only) sends the `approval` event to that one run.
- **Params are the tenant envelope.** Each instance gets `{ orgId, userId, requestId, year }` and nothing else, checked by a strict Zod schema. The instance ID is `org-<orgId>-run-<runId>`, built from the verified company, so a run code from another company names an instance this company's tools can never reach.
- **Fixed step names.** `count orders`, `read orders page 1…N`, `compute totals`, `save report`, `mark awaiting approval`, `wait for approval`, `publish report` (plus `mark expired` and `mark failed`). A page step's name comes from its page number, which comes from a saved step result, so the names are the same on every replay, and a restart or redeploy reuses finished steps instead of running them again.
- **Small step results.** Each page step reads up to 200 orders, adds them up by month, product and customer in SQL, stores that page's totals on the run's row, and returns only a count and a cursor (a step result may be at most 1 MiB). Raw rows never leave Neon.
- **Idempotent steps.** Page steps overwrite their own page entry; `compute totals` only reads the pages and overwrites the totals; `save report` is an UPSERT on `(org_id, run_id)`; the status steps set the same value again; publish leaves an already-published report alone.
- **Every step re-checks.** Before its work, each step checks that the run's record exists in the envelope's company (row-level security plus `org_id = $1`), was started by the envelope's user, for that year, and that the starter is still a member. All queries go through `forTenant()` with a fresh placement slot, so the tenant router picks the shared or the dedicated database exactly as for a tool call.
- **Authority at run time.** Right before publishing, the publish step re-reads in D1 that the approver is still an admin of the company and the starter is still a member. If either lost the right, the run ends `refused` with a plain reason, and nothing is published.
- **Waiting costs nothing.** `step.waitForEvent("wait for approval", { type: "approval", timeout: "7 days" })` suspends the instance: no code runs and no CPU is used while it waits. On timeout the run ends `expired`.
- **Retries per step.** Database steps: 5 retries, 5 s exponential backoff, 2-minute timeout. Publish: 3 retries, 10 s backoff. A step that keeps failing ends the run `failed`, and the Workflow records which step and a plain reason (migration 0016), because the engine's own error hides a `NonRetryableError`'s message.
- **Isolation in the tools.** Status and approve look the run up in the caller's company first. Another company's run, a run code that doesn't exist and (for members) someone else's run all get the same "not found" answer. No tool takes a company or user ID; the run code is a plain 10-character code.
- **Migrations `0015_reports` and `0016_report_failure_reason`** (additive): the `reports` table with `UNIQUE (org_id, run_id)`, forced row-level security (USING and WITH CHECK on `app.tenant_id`), no TRUNCATE, and SELECT/INSERT/UPDATE (no DELETE) for the connector role. Applied with `npm run db:migrate:all` to the step-11 branch and step 10's enterprise database.

## Watching runs in the Cloudflare dashboard

**Workers & Pages → Workflows → `learn-mcp-step-13-sales-report`** (the Workflow of Worker `learn-mcp-step-13`). Each instance is listed by its ID (`org-<orgId>-run-<runId>`) with its status (running, waiting, complete, errored). Open one to see each step, its attempts, its duration and its saved output. A retried step shows more than one attempt with the error of each failed try. From the terminal: `npx wrangler workflows instances list learn-mcp-step-13-sales-report` and `npx wrangler workflows instances describe learn-mcp-step-13-sales-report <instance-id>`.

## Limits and pricing that matter (free plan, from Cloudflare's docs, 2026-12-08)

- **Steps:** at most 1,024 steps per instance, and 3,000 steps per day are free. A 367-order report is 8 steps, and the server caps a report at 400 page steps (80,000 orders).
- **Step results and events:** at most 1 MiB each, which is why page steps return only a count and a cursor.
- **CPU:** 10 ms per step on the free plan. Wall-clock time per step is unlimited, and waiting for Neon doesn't count as CPU, which is why the totals are added up in SQL.
- **Concurrency:** 100 running instances per account. Instances waiting for an event or sleeping don't count, so reports waiting for approval are free to keep.
- **Creation rate:** 100 instances per second.
- **State:** 100 MB per instance; finished instances are kept for 3 days on the free plan; 1 GB-month of storage is free.
- **Requests:** 100,000 per day, shared with the Worker's own requests.

## Tests

- `test/report-workflow.test.ts` (15 tests), with the Workflows test helpers (`introspectWorkflow`, `introspectWorkflowInstance`) on the step-11-test Neon branch:
  - start returns a 10-character run code at once; the status moves forward through the steps; an admin approves; the report is published and its totals match an independent SQL count (367 orders, PKR 4,329,305.00);
  - an empty year gives an empty report; a future year or an extra field is refused;
  - retry: `read orders page 1` and `save report` each fail once and are retried, and the run has exactly one report row; the page and save steps run twice directly give the same single row; a step that always fails ends the run `failed` with the step, a plain reason and what to do;
  - restart safety: every step name is a fixed string (checked in the source), and after approval wakes the instance, the finished steps return their saved results (the same `computed_at`) instead of running again;
  - tenant isolation: company B gets the same "not found" for company A's run as for a code that doesn't exist, for both status and approve; a member who didn't start a run can't see it; runs with a forged or mismatched envelope, or extra params, are refused and write nothing;
  - non-admin can't approve, admin can;
  - authority at run time: approver demoted, approver removed, or starter removed between approval and publish → `refused`, not published; an approval event that doesn't match the recorded approver publishes nothing;
  - approval timeout → `expired`, and an expired run can't be approved.
- `test/reports-table.test.ts` (8 tests): row-level security and cross-tenant checks on `reports` as the connector role.
- Updated: `row-level-security`, `connector-role`, `sales-tools` and `tool-schemas` (annotations, a plain run code, no `\p{...}` pattern, no secret-looking names).
- `test/report-totals.test.ts` (regression): a company with 817 orders in 2026 (5 pages), whose saved totals by customer, product and month, and the summary's top customer, top product and best month, must equal one independent SQL aggregate. It failed on the old code (top product shown with PKR 846,940.00 instead of 2,695,000.00).
- Full suite after the fix: 36 files, 410 of 410 passed, with no reruns.

## Problems I hit and how I fixed them

1. **Wrong amounts for the report's leaders.** The top customer (and top product) had the right name but the wrong amount, for example Gulberg Grocers PKR 5,250.00 instead of PKR 440,105.00. The full totals tables were right. The summary query read each leader's name and its amount in two separate subqueries, and the amount's `ORDER BY revenue` sorted the text output column instead of the number, so "846940.00" beat "2695000.00". Now each leader's name and amount come from one row, sorted on the numeric column. A multi-page regression test checks every total.

## Shared resources (account limits)

- **Hyperdrive: shared with steps 10 to 12.** The account is at the free plan's limit of 10 Hyperdrive configs, so step 13 reuses `learn-mcp-step-11` (shared tier) and `learn-mcp-step-10-enterprise`, both with caching off.
- **Neon: shared branches.** The project is at its limit of 10 branches, so step 13 uses the `step-11` branch and tests on `step-11-test`. Migrations 0015 and 0016 are additive only, so steps 10 to 12 keep working.
- **Not shared:** step 13 has its own Worker, D1 database (`learn-mcp-step-13-auth`), KV namespace (`learn-mcp-step-13-settings`), queues (`learn-mcp-step-13-order-imports` and `-dlq`), Workflow and `BETTER_AUTH_SECRET`.

## Reflection

**What I learned**: A Workflow saves each step as it finishes, so after a crash or redeploy it skips the finished steps and carries on, as long as the step names never change.
**What was hard and how I got past it**: Following how the Workflow, the reports table and the three tools fit together. I got past it by running a report myself in Claude and watching its steps in the Cloudflare dashboard.
**What I will learn next on my own**: How MCP Tasks (step 14) put a standard layer on top of this Workflow, and which clients support it.
