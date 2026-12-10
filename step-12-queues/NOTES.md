https://learn-mcp-step-12.muhammadaijaz3333.workers.dev/mcp

# Step 12: Background Work with Queues (NOTES)

Live server: `learn-mcp-step-12` on Cloudflare Workers, version `6fd04f7a-9262-42b1-9296-123a077aefef`. Screenshots: `claude.png` and `chatgpt.png` in this folder (a bulk import started, then its status with the failed rows). Sample file: `sample-import.csv` (12 rows, 6 deliberately bad).

## How I built it

- **Two new tools.** `bulk_import_orders` takes CSV text (`customer,order_date,product,quantity`, one order of one product per row, columns in any order). It checks the size (at most 200,000 characters and 2,000 rows) and the header, records the import in a new `imports` table for the signed-in company, splits the rows into batches of 50 and sends each batch to the `learn-mcp-step-12-order-imports` queue, then answers straight away with an import ID. `get_import_status` reports rows imported, rows failed (the first 20 with their reasons, plus a count by reason), rows waiting and whether the import is finished.
- **Who may import.** Company admins only, because an import writes many orders at once. The tool checks the role for the request, and the consumer checks it again for every batch.
- **Producer and consumer in one Worker.** The same Worker that serves `/mcp` is bound as the queue's producer (`ORDER_IMPORTS`) and exports a `queue()` handler that consumes both the import queue and its dead-letter queue (`src/import-consumer.ts`). Consumer settings: up to 5 messages per batch or 5 seconds, 3 retries, at most 2 consumers at once, then the dead-letter queue `learn-mcp-step-12-order-imports-dlq`.
- **Tenant envelope.** Every message carries the step 7 envelope (`orgId`, `userId`, `requestId`) from the verified token. The consumer trusts nothing in the message: it reads the import through the tenant router with that company set for row-level security, checks the import was started by that user, and re-reads the user's membership and role in D1 right before writing.
- **Authority at run time.** If the user was removed, or is no longer an admin, the consumer marks the import refused with the reason and records the batch's rows as failed. Later batches see the refusal and write nothing, even if the user is promoted again.
- **Idempotent writes.** Delivery is at least once, so each row is claimed in `import_rows`, whose key is (company, import ID, row number), in the same transaction that writes its order. A message delivered twice, even at the same moment, writes each order once: the second delivery's claim waits for the first transaction and then finds the row already done.
- **Which errors retry.** A row problem (bad date, quantity, unknown customer or product, a value the database refuses) is recorded as a failed row with a reason and never retried. Each row runs inside a `SAVEPOINT`, so a failed row undoes only its own writes. A system problem (Neon unreachable, a dropped connection) rolls back the whole batch and the message is retried with a growing delay (10 s, 40 s, 90 s...). A malformed message is acknowledged and logged, because retrying can't fix it.
- **Dead-letter queue.** After 3 failed retries, a message goes to the dead-letter queue. Its consumer records the message's rows as failed (`gave_up`) unless they already have an outcome, so every import finishes instead of waiting forever.
- **Status is counted, not stored.** Progress is counted from `import_rows` each time, so it can't drift from the rows themselves.
- **Migration `0014_order_imports`** (additive): `imports`, `import_rows` (both with forced row-level security and no TRUNCATE), and a nullable `orders.import_id`. The connector role may read, add and update them, but never delete.
- **Step 11 lessons kept.** No tool schema uses a `\p{...}` regex, and no parameter is named like a secret (`test/tool-schemas.test.ts` checks both). Skills are served to every client, and `bulk_import_orders` takes one write from the step 11 rate limit.

## Tests

- `test/imports.test.ts`: CSV reading and size limits, splitting into batches of 50 inside the envelope, the producer, bad rows reported with reasons, idempotency (the same message twice, and twice at once), a passing failure retried only for the message that failed, the dead-letter path finishing an import, malformed messages, removal and demotion mid-import, envelopes naming another company or user, another company or a plain member reading the status, the rate limit.
- `test/tool-schemas.test.ts`: no `\p{...}` patterns, no secret-looking parameter names, and the right annotations on the two import tools.
- Updated for the new tables and tools: `row-level-security`, `connector-role`, `data-matrix` and `sales-tools` tests.
- Full suite result on version `6fd04f7a` (with `--retry=2`): 33 files, 385 of 385 tests passed, and no test needed a retry. (Step 11's suite, run first on its deployed code: 32 files, 364 of 364.)

## Shared resources (account limits)

- **Hyperdrive: shared with step 11 and step 10.** My Cloudflare account is at the free plan's limit of 10 Hyperdrive configs, so step 12 reuses step 11's shared config `learn-mcp-step-11` and step 10's enterprise config `learn-mcp-step-10-enterprise`. Both have caching off (checked with `wrangler hyperdrive get`).
- **Neon: shared branches.** The project is at its limit of 10 branches, so step 12 uses the `step-11` branch for the shared tier and step 11's empty `step-11-test` branch for the tests. That's safe because migration `0014_order_imports` is additive only: two new tables and a new nullable column, which step 11's code never reads or writes. Step 11 keeps working on the same branch.
- **Not shared:** step 12 has its own Worker, D1 database (`learn-mcp-step-12-auth`), KV namespace (`learn-mcp-step-12-settings`), queues and `BETTER_AUTH_SECRET`.

## How bulk_import_orders would change with MCP file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (the 200,000-character limit). With the File Uploads extension (an experimental draft in November 2026), the flow would be:

1. The model calls a tool such as `start_order_import` with just the file name and size. The server checks the size limit and the caller's role, creates the `imports` row, and returns an upload target: a short-lived pre-signed URL for Cloudflare R2, with the object key `org:<orgId>:imports:<importId>.csv` built by the tenant helper, never from tool input.
2. The client sends the file straight to that URL over HTTPS, so the bytes never pass through the model, and the limit can rise to many megabytes.
3. An R2 event notification (or a `finish_order_import` call) puts one message on the queue. The consumer streams the object from R2, checks it really is under the company's prefix, and splits it into the same batches of 50. Everything after that (envelope, role re-check, idempotent rows, dead-letter queue, `get_import_status`) stays the same.
4. A lifecycle rule deletes uploaded files after a few days.

## Problems I hit and how I fixed them

1. **Two of my own tests were wrong.** "An admin's list of imports is empty after a rate-limited call" failed, because an admin rightly sees every import in the company. The test now checks that no import was recorded for that user. The test helper's `getQueueResult` doesn't report the retry delay, so I test the back-off function on its own instead.
2. **The account limits** (10 Hyperdrive configs, 10 Neon branches): I reused step 11's resources and kept the migration additive (see "Shared resources" above). Before migrating, I checked that the hosts `db:migrate:all` printed were exactly the two Hyperdrive origins.

## Reflection

**What I learned**: A queue can deliver the same message more than once, so each row is saved with a unique key (company, import ID and row number). When a message arrives again, the key is already taken and the row is skipped, so each order is created only once.
**What was hard and how I got past it**: Understanding how queues work, and working within my account's limits on Hyperdrive configs and Neon branches. I got past it by asking Claude to explain each part step by step and then testing the import myself in Claude and ChatGPT.
**What I will learn next on my own**: How a Cloudflare Workflow differs from a queue, and when to choose one or the other, ready for step 13.
