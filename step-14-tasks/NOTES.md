https://learn-mcp-step-14.muhammadaijaz3333.workers.dev/mcp

# Step 14: Long-Running Work with Tasks (NOTES)

> Deployed 2026-12-11 as Worker version `d633828b-26d3-44f7-9b06-e1b12bb7ae91` (plain tool descriptions and a form confirmation for `cancel_report`; earlier deploys `5e8ddff5` added `cancel_report`, `c3a1c3e4` was the first). Unsigned `/mcp` answers 401 and the OAuth metadata 200; step 13 still answers the same. Signed in through Claude on 2026-12-11: `whoami` answered with my company and the admin role, so sign-in, the OAuth token flow and a signed-in `/mcp` call all work on step 14.

## How I built it

- **One Workflow, now with a Tasks face.** The step 13 `GenerateSalesReport` Workflow still does the work. The new `generate_sales_report` tool starts one instance and, for a client that declares the Tasks extension (`io.modelcontextprotocol/tasks`) in its per-request capabilities, answers at once with a `CreateTaskResult` (`resultType: "task"`). The task ID **is the Workflow instance ID**, `org-<orgId>-run-<runId>`, built from the verified company.
- **The extension, written by hand.** Neither `@modelcontextprotocol/server` 2.4.0 nor `agents` 0.35.0 has a server-side runtime for the 2026-07-28 Tasks extension (the SDK keeps only the old 2025-11-25 task types, "with no SDK runtime"). So `src/report-tasks.ts` implements `tasks/get`, `tasks/update` and `tasks/cancel` itself, following the ext-tasks specification (`specification/2026-07-28/tasks.md`), and the server advertises the extension in `server/discover`. A client that didn't declare the extension never gets a task (it gets a plain result with a run code) and gets `-32021` from `tasks/*`.
- **State only from the Workflow and Neon.** `tasks/get` reads the run's row (as the caller's company, under row-level security) and, while it runs, the instance's status. Mapping: `queued`/`reading`/`computing`/`saved` → `working`; `awaiting_confirmation` → `input_required`; `awaiting_approval`/`publishing`/`published`/`expired` → `completed` (the saved report is the result); `cancelled`, or refused before the report was saved → `cancelled` with the reason; a Workflow that errored after its retries → `failed` with a plain reason (`statusMessage`) and a JSON-RPC `-32603` error.
- **Progress from real stages.** The count step records the page total and each page step its page number, so the task says "Reading orders: 2 of 5 pages done (43%)".
- **Cancel.** `tasks/cancel` ends the run in Neon first, then terminates the instance. Every step re-checks the run first, so nothing is saved or published afterwards.
- **Cancel without Tasks: `cancel_report`.** The fallback takes the same 10-character `run_id` as the other fallback tools and uses the same cancel path as `tasks/cancel` (one shared helper): another company's run, an unknown code and a run this member may not see all get the same "No report run" answer; only the starter or a company admin may cancel; a run that has already finished (report saved or published), failed or been cancelled is left alone and the answer says so (`cancelled: false`). Annotations: not read-only, destructive, idempotent. Before it cancels anything it asks the user to confirm in a form, with the same sealed, stateless elicitation as `clear_draft` (the `requestState` is bound to the company, user, tool and run, so no one else can replay it). A client that can't show forms is refused with a plain message to confirm in chat first. There is deliberately no code fallback, so ChatGPT without form elicitation can't cancel a running report from here. A run that has already ended is answered without asking, because nothing would change.
- **Plain tool descriptions.** ChatGPT's permission prompt flagged `cancel_report` as a "Suspicious Instruction". So the descriptions of every tool added or changed in steps 13 and 14 (`start_sales_report`, `get_report_status`, `approve_report`, `generate_sales_report`, `view_report_progress`, `cancel_report`, `remove_member`) now only say what the tool does, who may use it and what it refuses. Every "use this when", "confirm with the user before calling" and "call again until" is gone. How a call should be treated is left to the annotations. `test/tool-schemas.test.ts` fails if any tool's description or title contains risk, classifier, label, ignore, LOW or HIGH, or if those seven tools tell the model how to treat the call.
- **Long reports ask first.** `months` (default 12, at most 24) covers that many months ending 31 December of `year`. Over 12, the Workflow stops after counting, the task goes to `input_required` with an elicitation form stating the size ("18 months (July 2025 to December 2026): N orders read in P pages. Run it?"), and `step.waitForEvent("wait for confirmation", { timeout: "1 day" })` waits. `tasks/update` sends the answer. It is accepted only from the same company and the same user who started the task, and only if that user is still a member. A starter removed while the task waits gets it cancelled with a reason.
- **Fallbacks kept.** `start_sales_report`, `get_report_status` and `approve_report` work as in step 13. A client without Tasks calls `generate_sales_report` and gets a run code, then `view_report_progress`, and can stop it with `cancel_report`. Over 12 months it confirms first through an elicitation form or the two-call code.
- **TaskStatus widget.** `widgets/task-status.tsx` (shown with `generate_sales_report` and `view_report_progress`) draws a progress bar from the real stages, checks again every 3 seconds through `view_report_progress`, and then shows the summary and the full tables. Without widgets, the tool's text says the same things.
- **Migration `0017_report_tasks`** (additive): new nullable or defaulted columns on `reports` and a status check widened to a superset, so steps 10 to 13 keep working on the shared branch.

## Tasks client support (checked 2026-12-10)

From the [extension support matrix](https://modelcontextprotocol.io/extensions/client-matrix):

- **Claude (web, claude.ai): Tasks supported.** **Claude Desktop: not listed as supported.** Claude Code: supported. The step README also cites Anthropic's announcement (24 November 2026) of Tasks for Pro, Max and Ultra plans, still rolling out to Team and Enterprise.
- **ChatGPT: Tasks not supported.** ChatGPT uses the fallback: `generate_sales_report` (plain result with a run code), `view_report_progress` / `get_report_status`, `cancel_report` and `approve_report`.
- Tested in practice on 2026-12-11: see "Client testing" below.

## Client testing

- **Secrets fixed first.** Step 14's `BETTER_AUTH_SECRET` now matches step 13's, because the two share the signing key in the shared D1 database and Better Auth encrypts it with that secret. The stray secret whose name was a pasted value is deleted.
- **Claude** (connected as "Stockroom Step 14"; screenshot `claude.png`):
  - Sign-in works, and `whoami` returns my company (admin, shared tier).
  - `start_sales_report` for 2026, then `cancel_report` straight away: the report (run `58MDDCWR8N`) had already been read and saved by the time cancel arrived. So `cancel_report` changed nothing and said why. The report is waiting for an admin's approval and was not published. This is the "a finished run is left alone" rule working.
  - `generate_sales_report` started a 12-month run (`UTZKPAZLWX`). The TaskStatus widget showed in the chat with its run code, period and progress bar ("Working: waiting to start (0%)").
  - An 18-month `generate_sales_report` ("runs as a task") asked to confirm the size first. The confirmation was declined, so nothing ran and Claude marked the call Failed. Over 12 months, nothing starts without a yes.
- **ChatGPT** (connected in ChatGPT Plugins, using the fallback tools; screenshot `chatgpt.png`):
  - The tools are listed and callable through the fallback path.
  - `get_report_status` for run `58MDDCWR8N` (started from Claude) answered "No report run 58MDDCWR8N was found for you in this company…", which ChatGPT shows as `INVALID_ARGUMENT`. That is the same answer as for an unknown run code. A run can be seen only by the person who started it, or by an admin of the company that owns it. So ChatGPT's connection isn't that admin in that company; probably it signed in as another user or company (`whoami` in ChatGPT would show which). Tenant isolation is working: the answer doesn't even reveal that the run exists.
- **A client caches the tool list.** After redeploying, the connector still showed the old step 13 description of `get_report_status`. Reconnecting the connector loads the new, plain descriptions.

## Deviation: the D1 database is shared with step 13

The Cloudflare free plan allows 10 D1 databases, and all 10 are used by steps 4 to 13. None of those steps has been graded yet, so deleting one wasn't allowed. On my instructor's and colleagues' guidance, step 14 binds step 13's sign-in database `learn-mcp-step-13-auth` (same `database_id`) and only ever makes additive changes to it. Users and companies are therefore shared with step 13. Step 14 still has its own Worker, `BETTER_AUTH_SECRET`, KV namespace (`learn-mcp-step-14-settings`), queues (`learn-mcp-step-14-order-imports` and `-dlq`) and Workflow (`learn-mcp-step-14-sales-report`).

## Other shared resources (account limits)

- **Hyperdrive:** reuses `learn-mcp-step-11` and `learn-mcp-step-10-enterprise` (caching off, checked with `wrangler hyperdrive get`).
- **Neon:** uses the `step-11` branch and tests on `step-11-test`; migration 0017 is additive.

## Limits

- Task IDs carry a 10-character run code (50 random bits). Guessing one gains nothing, because every task call checks company and user first.
- `inputRequests` keys are unique per task (`confirm_size`, asked once).
- A task result lists at most 200 products and 200 customers (with a count of the rest).
- No `notifications/tasks` push yet: clients poll `tasks/get` at the suggested 3 s interval.
- A completed task stays completed even if the report is later refused at publish (a terminal task never changes); `get_report_status` shows the publish outcome.

## Tests

- New: `test/report-tasks.test.ts` (one test per checklist line, plus the regression check that a completed task's totals equal an independent SQL aggregate over several pages, for 12 and 18 months, and a status-mapping table).
- Updated for step 14: `sales-tools`, `tool-schemas`, `widgets`, `report-workflow` and `report-totals` (months are now `YYYY-MM`, and the best month carries its year).
- Results (2026-12-10/11, Neon test branch `step-11-test`):
  - `test/report-tasks.test.ts`: first run 26 passed, 5 failed. One cause: the SDK moves the reserved `inputResponses` param out of `params` into `ctx.mcpReq.inputResponses`, so `tasks/update` never saw the answer. Fixed by reading it from the request context; rerun **31 of 31 passed**.
  - Full suite: 442 of 443 passed. The one failure was step 13's list of fixed Workflow step names, which didn't include step 14's three new steps (`wait for confirmation`, `mark not confirmed`, `apply confirmation`). Added them; `report-workflow.test.ts` rerun **15 of 15 passed**, so **443 of 443** in total.
  - After adding `cancel_report` (2026-12-11): 4 new tests (cancel while working, cancel while waiting in `input_required`, another company refused like an unknown run, a finished run left alone and still publishable) and the tool-list and schema tests updated. Full suite **447 of 447 passed** on the first run.
  - After the plain descriptions and the `cancel_report` confirmation (2026-12-11): 5 new tests (two description guards; confirm, with a replay by another user refused; decline; a client without forms refused), and the existing `cancel_report` tests now confirm through the form. Full suite: 451 of 452 passed. The one failure was `data-matrix.test.ts` (`answer_business_question`, not touched here), a Neon flake that passed 13 of 13 when rerun once, so **452 of 452**.
- Migration `0017_report_tasks` applied to the shared step-11 branch and step 10's enterprise database (both now at version 0017), after a dry run confirmed the hosts.

Practice:

## Reflection

**What I learned**: A long job shouldn't live inside a tool call. MCP Tasks let the client follow a Workflow by a task ID, so the work, the progress and the result come from Cloudflare Workflows and Neon, not the chat. The same rules still apply to a task: the company comes from the token, another company's task gets the same answer as an unknown one, and a removed user's waiting task is cancelled. I also learned that annotations, not descriptions, are where a tool says how risky it is.
**What was hard and how I got past it**: The SDK has no server-side Tasks support, so `tasks/get`, `tasks/update` and `tasks/cancel` had to be written from the spec. The first test run failed because the SDK moves `inputResponses` out of the request params into the request context. A test that failed for one clear reason pointed straight at it. Sharing step 13's D1 database was hard too, because the shared signing key only works with the same secret. ChatGPT flagging `cancel_report`'s description as a suspicious instruction taught me to describe what a tool does, not tell the model what to do.
**What I will learn next on my own**: How Claude and ChatGPT actually show tasks, progress and elicitation forms as support rolls out, and how to give clients without forms a safe way to confirm. Next is step 15: pushing status changes as Events instead of making the client poll.
