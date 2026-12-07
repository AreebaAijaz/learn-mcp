# Step 06 notes: Neon in production

**Live server:** https://learn-mcp-step-06.muhammadaijaz3333.workers.dev/mcp

## What I built

- **Hyperdrive in front of Neon.** The Worker reaches Neon only through the `HYPERDRIVE` binding and holds no connection string. Hyperdrive's origin is the `step-06` branch's direct string for `stockroom_app`. Query caching is **off**, because the cache keys on the SQL text and not on the company set in the transaction, so it could hand one company's rows to another.
- **Branches.**
  - `step-06` is production: the deployed Worker uses it.
  - `step-06-dev` is for development: `npm run dev` uses it.
  - `step-06-test` is empty: each test run creates and drops its own database there.
- **A least-privilege role, `stockroom_app`** (`0005_connector_role.sql`). It can sign in, but has no superuser rights, no `BYPASSRLS`, no `CREATEDB` or `CREATEROLE`, and isn't a member of any other role. It can only:
  - read the business tables;
  - add rows to `orders` and `order_items`;
  - add and update rows in `order_counters`.

  It can't delete or `TRUNCATE` anything.
- **Paginated list tools.**
  - `list_orders` pages through orders newest first. The cursor is tied to the filters it was made with. Every page says how many orders match in all and what they are worth. The exact `nextCursor` is in the text result too.
  - `get_sales_summary` totals sales by month, product or customer. The rest of the products or customers are added up as `other_revenue`, so the totals always add up.
- **A transactional write tool, `create_order`.** It looks up the customer and the products, takes the company's next order number from a per-company counter, and prices each line at the product's list price. It saves the whole order or nothing. The id of the user who created it comes from the verified token, never from the input (`0006_create_order.sql`).
- **Row-level security** (`0007_row_level_security.sql`).
  - All seven company tables have row-level security turned on and forced.
  - Each has one policy for every role: `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)`.
  - If no company is set, a query sees nothing and can write nothing.
  - `TRUNCATE` is revoked from every role, the owner included.
  - Every tool goes through one helper, `forTenant()` in `src/db.ts`. It opens a transaction, sets the company from the verified token with `set_config(..., true)`, runs the queries, and commits. The setting ends with the transaction, so a pooled Hyperdrive connection never carries one company into another request.

## Which check caught which bug

I planted each bug, ran the tests, then removed it.

| Planted bug | Caught by | Not caught by |
|---|---|---|
| 1. A policy on `orders` with `WITH CHECK (true)` | The data matrix: "Alpha can't write a row for Bravo" failed. Bravo's order count and order list were also wrong. The policy check in `row-level-security.test.ts` failed too. | The query check |
| 2. `list_orders` running outside `forTenant` (no company set) | The data matrix's own-data checks: Alpha saw 0 orders instead of 367, and Bravo couldn't find its own order. Row-level security failed closed, so nothing leaked. | The policy checks, the query check |
| 3. `customer_last_order` with no `org_id` filter | Only the query check (`query-org-filter.test.ts`), which runs every query as the owner. On Neon the owner has `BYPASSRLS`, so it skips row-level security. | The data matrix, the policy checks |

<!-- Explain in your own words why bug 3 gets past the data matrix, and why that still matters. -->

`row-level-security.test.ts` also proves that neither `neondb_owner` nor `stockroom_app` may `TRUNCATE` any company table.

## A bug I found on the live server

In Claude, `list_orders` said "call again with this nextCursor", but the cursor was only in `structuredContent`, which some clients don't show the model. So Claude couldn't get the next page. I fixed it in two ways:
- The exact cursor is now in the text, after the business-data block.
- A test pages through all 367 orders using only the text.

I then checked the other tools. `describe_schema` had the same gap: column meanings were only in `structuredContent`. They are now in its text too, with a test.

## Evidence

- Tests: 206 passing in 18 files; the typecheck is clean.
- The live `/mcp` returns `401` with a `WWW-Authenticate` header when there's no token or a bad one.
- Migrations `0005`, `0006` and `0007` were run on `step-06` and `step-06-dev`.
- Hyperdrive: queries show up in the config's Metrics in the Cloudflare dashboard, with no cache hits. On Neon, `pg_stat_activity` shows `stockroom_app` connections from Cloudflare.
- Screenshots: `claude.png` and `claude-2.png` (Claude), `chatgpt.png` and `chatgpt-2.png` (ChatGPT). They show paging through orders and creating an order.


## Reflection

<!-- Three lines in your own words. -->
- **What I learned:** I learned RLS, Hyperdrive pooling, why caching off.
- **What was hard and how I got past it:** The cursor bug in Claude, figured out structuredContent is hidden.
- **What I will learn next on my own:** I'll read about pgvector before step 8



