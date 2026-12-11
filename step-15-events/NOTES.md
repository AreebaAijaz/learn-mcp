https://learn-mcp-step-15.muhammadaijaz3333.workers.dev/mcp

# Step 15: Events (NOTES)

> Deployed 2026-12-11 as Worker version `ca2ab370-1eb7-4ff3-bee0-fa426b852d09` (the first deploy was `508736fd`, then `53f72b14` after the secret was set). Unsigned `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata=...`; the OAuth protected-resource and authorization-server metadata answer 200, and `/api/auth/jwks` answers 200 (so the shared secret matches). Steps 13 and 14 still answer the same (401 and 200). Tested live in Claude and ChatGPT on 2026-12-11. A threshold order created both events, and a second order created only `order.created`. ChatGPT saw only its own company's events.

## How I built it

- **Two events.** `order.created` (order number, date, customer name, total, number of lines) and `sales.threshold_reached` (month, total, threshold and the order that crossed it). Both carry the company (`orgId`, the tenant envelope) and a unique event ID (`evt_` + 20 capitals and digits). Each payload has a strict Zod schema (`src/events.ts`), checked before it is stored, so no address, city, phone, email or user ID can get in. The same schemas become the `payloadSchema` in `events/list`.
- **Transactional outbox.** Migration `0018_events_outbox` (additive) adds `public.event_outbox` with forced row-level security on `app.tenant_id` (USING and WITH CHECK), SELECT and INSERT for the connector role, UPDATE on `published_at` only, and no DELETE or TRUNCATE. `createOrder()` writes the events in the order's own transaction, so a rolled-back order never has an event. Every path that saves an order (create_order, submit_draft, the order form and bulk import rows) goes through `createOrder()`.
- **Publishing through a queue.** After the commit, the tool sends one small message ("publish this company's outbox") to the new queue `learn-mcp-step-15-events` (with a dead-letter queue). The consumer (`src/event-publisher.ts`) reads every unpublished row for the company, delivers it, then marks it published. A slow or failing webhook only slows the consumer, never `create_order`. If the queue send itself fails, the row stays unpublished and goes out with the company's next publish (the next order, or a `list_recent_events` / `events/poll` call that sees an unpublished row older than a minute).
- **At least once, deduplicated by event ID.** A retried queue message can deliver an event twice. Every delivery carries its `eventId`, so receivers drop copies, and the EventHub remembers the last 200 event IDs delivered to each subscription, so a retried publish skips subscribers it already reached.
- **Threshold, once per month.** An admin sets the company's monthly threshold with `set_monthly_sales_threshold` (a new nullable `company_settings.monthly_sales_threshold` column). Inside the order's transaction, `recordOrderEvents()` checks whether this order took the month's total from below the threshold to at or above it. The outbox has a unique `(org_id, dedupe_key)` with `threshold:<month>:<threshold>`, and the company's EventHub Durable Object remembers the last threshold sent per month and refuses the same or a lower one again.
- **The Events extension, by hand.** Neither `@modelcontextprotocol/server` 2.4.0 nor `agents` 0.35.0 has an Events runtime, so `src/events-extension.ts` implements it from the spec (ext-events, `specification/beta/events`): `events/list`, `events/poll` (opaque cursor, `null` = start from now, `nextPollMs` 5000) and webhook `events/subscribe` / `events/unsubscribe`. The capability `extensions["io.modelcontextprotocol/events"] = {}` is advertised in `server/discover`.
- **Delivery modes: poll and webhook, not push.** Push (`events/stream`) needs one long-lived stream per subscription, and this Worker is stateless (a fresh server per request, nothing kept between requests). So push is not implemented, no event lists it in `delivery`, and `events/stream` answers -32601.
- **Webhooks.** `src/webhook.ts` checks every URL itself: https only, default port, no user name or password, no local or reserved names, no private, loopback, link-local, carrier-grade NAT, documentation, multicast or IPv4-mapped private addresses, either as a literal or after resolving the name with DNS over HTTPS. It checks again before every delivery. Redirects are never followed (`redirect: "manual"`; a 3xx is a failure), and each request has a 5-second timeout. Before the first delivery the endpoint must echo a verification challenge. Deliveries are signed with the Standard Webhooks profile: `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>`, plus `X-MCP-Subscription-Id`. `verifyDelivery()` shows a receiver how to check it. A failed delivery is retried on its own through the queue (30 s, 2 min, 8 min; 4 tries in all, keeping the same `webhook-id`).
- **Fallback tools for Claude and ChatGPT.** `list_recent_events` (company-scoped, newest first, a limit, no personal data), `subscribe_event_webhook` (admins; returns the signing key once), `list_event_subscriptions` (your own, never a key), `unsubscribe_event_webhook` (removes one; confirmed through the same sealed form as `clear_draft` and `cancel_report`) and `set_monthly_sales_threshold` (admins; with no amount it only shows this month's total and the threshold). `create_order`'s description was rewritten. Every new or changed description says only what the tool does, who may use it and what it refuses; risk information is in the annotations. `test/tool-schemas.test.ts` guards them.

## Events client support (checked 2026-12-11)

From the [extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (the page shows no "last updated" date):

| Client | Events support | What this server gives it |
| --- | --- | --- |
| Claude (claude.ai web) | Not listed | `list_recent_events` and the webhook tools; the rest of the server works as before |
| Claude Desktop | Not listed | Same as Claude web |
| Claude Code | Not listed | Same |
| ChatGPT | Webhook only | `events/subscribe` with a webhook (if ChatGPT uses it), plus the same fallback tools |

Delivery modes this server implements and advertises: **poll** and **webhook**. Not implemented: **push**.

## Requirement table

| Requirement | Tool or mechanism | Works in Claude web | Works in ChatGPT |
| --- | --- | --- | --- |
| `order.created` event (ID, total, customer name; no personal data) | Outbox row written in `createOrder()`'s transaction | Seen through `list_recent_events` | Seen through `list_recent_events` or a webhook |
| `sales.threshold_reached` (month, total, threshold) once per month | Outbox dedupe key and the EventHub's last threshold per month | `set_monthly_sales_threshold` + `create_order`, then `list_recent_events` | Same |
| Configurable threshold, admins only | `set_monthly_sales_threshold` | Yes | Yes |
| Unique event ID, tenant envelope | `eventId`, `orgId` in every payload | Yes | Yes |
| Publish through a queue, never blocking `create_order` | Queue `learn-mcp-step-15-events` + DLQ | Yes (server side) | Yes (server side) |
| Rolled-back order sends nothing; failed send loses nothing | Transactional outbox, publish drains all unpublished rows | Server side | Server side |
| Subscriptions per company | EventHub Durable Object `org:<orgId>` | Webhook tools | Webhook tools or `events/subscribe` |
| Re-check subscriber at delivery | D1 role check before every delivery | Server side | Server side |
| Webhook guard and signature | `src/webhook.ts` | Server side | Server side |
| Poll delivery | `events/poll` (extension) | No (not supported); fallback `list_recent_events` | No (webhook only); fallback `list_recent_events` |
| Push delivery | Not implemented, not advertised | No | No |
| Webhook delivery | `events/subscribe` (extension) and `subscribe_event_webhook` (tool) | Tool only | Extension (per matrix) and tool |
| Plain fallback to read events | `list_recent_events` | Yes | Yes |
| Plain subscribe / unsubscribe | `subscribe_event_webhook`, `list_event_subscriptions`, `unsubscribe_event_webhook` | Yes (unsubscribe needs the form) | Yes (unsubscribe needs the form) |
| Event leads to a task or widget | Example flow below | Yes | Yes (fallback tools) |

## Example flow: an event leads to a report task or a widget

1. An admin sets the threshold: "Set our monthly sales threshold to just above this month's total" → `set_monthly_sales_threshold` (first with no amount to see the total, then with the amount).
2. A salesperson records an order with `create_order`. The order and its `order.created` event commit together; the order takes the month past the threshold, so `sales.threshold_reached` is written in the same transaction.
3. The queue publishes both. A webhook subscriber (for example the manager's automation) receives the signed `sales.threshold_reached` with `month`, `total`, `threshold` and `order_id`. A client without Events sees it with `list_recent_events`.
4. The model (or the automation) reacts using the IDs in the event, not data inside it:
   - "Sales for 2026-12 passed the threshold. Build the report": `generate_sales_report` starts the report task (Claude shows the TaskStatus widget and a task; ChatGPT gets a run code and uses `view_report_progress`).
   - "Show me this month by product": `get_sales_summary` with `group_by: "product"` and the month's dates, shown as the sales chart widget.
5. The event carried only IDs and numbers; everything else came from the normal tools, with their own company and role checks.

## Where subscriptions live: the trade-off

The README offers two places. I chose **one EventHub Durable Object per company**, named `org:<orgId>` from the verified company ID.

- **Per user (UserState)** keeps each user's subscriptions with their other state and needs no extra class. But both events are company-wide, so every publish would have to find and read every subscribed user's object, and the "last threshold sent this month" would have no single home.
- **Per company (EventHub)** gives one place to fan out and one place for the threshold state, updated one request at a time, so two publishers can't both send it. The cost is that one object holds every subscriber in the company. So it re-checks each subscriber's role in D1 at delivery, a user can only see and change their own entries, and the object checks its own name and recorded owner on every call.

## Deviation: the D1 database is shared with step 13

The free plan allows 10 D1 databases and all are used by steps 4 to 13, so step 15 binds step 13's database (`learn-mcp-step-13-auth`, same `database_id`) on a colleague's advice, with additive changes only. Users and companies are shared with steps 13 and 14, so `BETTER_AUTH_SECRET` has the same value as theirs (copied from step 14's `.dev.vars` by a local script and piped to `wrangler secret put`; the value was never printed).

## Other shared resources (account limits)

- **Hyperdrive:** reuses `learn-mcp-step-11` and `learn-mcp-step-10-enterprise` (caching off).
- **Neon:** uses the `step-11` branch (and step 10's enterprise database); tests run on `step-11-test`. Migration 0018 is additive and was applied to both after a dry run showed only 0018 pending.
- **Own resources for step 15:** Worker `learn-mcp-step-15`, KV namespace `learn-mcp-step-15-settings`, queues `learn-mcp-step-15-order-imports` (+ `-dlq`) and `learn-mcp-step-15-events` (+ `-dlq`), Workflow `learn-mcp-step-15-sales-report`, Durable Object migration tag `v2` (new class `EventHub`).

## Tests

- New test files: `test/events-outbox.test.ts` (outbox catalog and grants, the event written in the order's own transaction, a rolled-back order writes nothing, no personal data, company B can't see A's events, threshold once per month), `test/events-delivery.test.ts` (signed delivery, B never gets A's events, a duplicate ignored by event ID, removed and demoted subscribers get nothing, failing and slow webhooks, a failed queue send loses nothing, a failed consumer run is retried, threshold delivered once, the URL guard and redirects, the signature and a tampered payload) and `test/events-tools.test.ts` (the extension methods over MCP, `list_recent_events`, `create_order` returning before any webhook, the live threshold flow, and the webhook tools including the sealed form confirmation).
- Updated: `tool-schemas` (the description guard now covers the five new tools and `create_order`, plus their annotations), `connector-role` and `row-level-security` (the outbox table), `sales-tools` (tool list and annotations), and the `create_order` description checks in `skills` and `widgets` (facts only now).
- New `test/capture-events.ts` setup file: by default the tests capture the events queue send instead of starting the real consumer for every order.
- Results (2026-12-11, Neon test branch `step-11-test`):
  - Stage 1 to 3, `events-outbox.test.ts`: 10 of 11 passed on the first run. The one failure was the test's own query (it asked for a `phone` column that `customers` doesn't have). After that fix it passed in both full runs.
  - Stage 4 to 6, `events-delivery.test.ts`: **16 of 16 passed**. One unhandled rejection from a Durable Object call that was expected to throw; that check now runs inside the object.
  - Stage 7, `events-tools.test.ts` + `tool-schemas.test.ts`: 22 of 24 passed. Two fixes to the tests' own expectations (`events/unsubscribe` also returns `resultType`, and a key-sort order).
  - Full suite, first run: 485 of 496 passed. Four failures were older tests expecting the old tool list or `create_order`'s old instruction wording. Seven were timeouts or "database could not be reached", because every order in every test file now started the real queue consumer. Fixed by updating those tests and capturing the events queue send by default; the eight files rerun: 95 of 96, then the last expected-list order fixed.
  - Full suite, second run: **496 of 496 passed** (40 files, about 23 minutes).

## Problems I hit

- **Stale caches from copying `node_modules`.** The first test run failed to load any file ("Module not found: ...\\learn-mcp\\dist\\widgets\\orders-table.html"). The vitest and vite caches copied from step 14 pointed to the wrong place. Deleting `node_modules/.vite`, `.vite-temp`, `.vitest-cache` and `.cache` fixed it.
- **Extra load from the events consumer in the old tests** (see Tests): fixed by capturing the queue send in tests.
- **Old tests demanded instruction wording.** `skills` and `widgets` checked that `create_order` said "never call it twice" and "Use this when". This step's rule is that descriptions state facts only, so those checks now look for the facts instead ("Each call creates a separate order", and that it names `open_order_form`).
- **Push delivery doesn't fit a stateless Worker**, so it isn't implemented or advertised (see How I built it).

## What is only proven by tests, not live

- Webhook delivery, the signature, retries, the slow and failing endpoint cases, the URL guard and the removed-member drop are proven by tests against a pretend Internet (`WEBHOOK_TRANSPORT = "test"`, set only by `vitest.config.ts`). Live, a webhook needs a real https receiver that echoes the verification challenge; none was set up.
- `events/poll`, `events/subscribe` and `events/unsubscribe` are proven by tests that call them over MCP like a client. Neither Claude nor ChatGPT calls `events/poll`; whether ChatGPT calls `events/subscribe` against this server was not tried.
- A failed queue send and a failed consumer run are simulated in tests; they were not forced live.

## Project defence

https://youtu.be/jgLjvpEd0_I


## Reflections 

**What I learned**: How to send events from an MCP server safely. 
**What was hard and how I got past it**: After adding events, 11 old tests failed with timeouts and old wording checks. I found every order was starting the real queue consumer and slowing the database, so the tests now capture that message, and I updated the old checks. All 496 tests passed.
**What I will learn next on my own**: How to build a real webhook receiver that checks the signature, and how push delivery works over a long-lived stream.
