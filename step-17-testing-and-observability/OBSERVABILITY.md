# Observability: learn-mcp-step-17

Where to look when something breaks. Everything is in the Cloudflare dashboard under **Workers & Pages → learn-mcp-step-17 → Observability**, or from the terminal with `npx cf o11y telemetry query` (stored logs and traces) and `npx cf observability tail` (live logs). Claude runs these; you approve them.

## What the server records

- **One JSON log line per tool call** (`src/guard.ts`): `event: "tool_call"`, `tool`, `userId`, `orgId`, `requestId`, `durationMs`, `outcome` (`ok`, `input_required` or `error`) and, on an error, `errorType` (`tool_error` for a refused call, else the error class such as `DatabaseUnavailableError`). Never arguments, results, names, emails, secrets or tokens (`test/observability-log.test.ts` proves it).
- **Workers Logs**: those lines plus every `console.error` (database, queue, Workflow and webhook failures log the error code and the `requestId`, never SQL or values) and one invocation log per request. Enabled in `wrangler.jsonc` (`observability.logs`), every request sampled.
- **Traces**: automatic spans for each fetch, D1, KV, Durable Object, queue and Workflow call, plus custom spans (`src/trace.ts`): `db.transaction` (every `forTenant()`), `queue.send` (import batches and event publishes) and `workflow.create` (sales reports). Each carries `org.id`, `request.id` where known, and counts. Enabled in `wrangler.jsonc` (`observability.traces`).
- **The audit log** in Neon (`audit_log`, step 16): one row per tool call, the permanent record of who did what.
- **Metrics**: requests, errors, CPU time and duration in the dashboard's Metrics tab.

## Where to look for

**Errors.** Filter the logs on `outcome = error` (tool calls) or level `error` (everything else). `errorType` says what kind; the `requestId` leads to the rest of that request's lines and its trace. In the Metrics tab, the error rate shows when it started.

**Slow calls.** Filter on `event = tool_call` and sort by `durationMs`, or query `durationMs > 3000`. Open the trace of the slow request: if `db.transaction` takes most of it, check how the Worker reaches Neon (Hyperdrive, a sleeping branch) before touching the query.

**One company's calls.** Filter on `orgId = <the company's ID>` (from `whoami` or the audit log). For one person, add `userId`. The audit log answers the same question permanently, after the logs have expired.

**A failed queue job.** For an import: `get_import_status` shows the failed rows and reasons. In the logs, look for `import messages could not be queued` (the send failed; carries the `requestId`) and the consumer's lines for the queue `learn-mcp-step-17-order-imports`; a message that failed every retry goes to `learn-mcp-step-17-order-imports-dlq`, whose consumer marks its rows failed. For events, the same with `learn-mcp-step-17-events` and its `-dlq`. Each message carries the tenant envelope's `requestId`, so search for it to join the request that started the job to the consumer's lines (the consumer's spans are a separate trace).

## Known gaps

- The queue consumer's and the Workflow's spans are separate traces from the request that started them: the trace context is not yet carried in the message. They are joined by `requestId` in the logs instead.
- Logs are kept for a few days on the free plan; the audit log is the long-term record.
