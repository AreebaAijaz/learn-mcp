Live server: https://learn-mcp-step-21.muhammadaijaz3333.workers.dev/mcp (staging: https://learn-mcp-step-21-staging.muhammadaijaz3333.workers.dev/mcp)

# Step 21 notes: Stockroom Inventory (capstone)

Stockroom Inventory is Stockroom's next product: a stock and purchasing assistant for one small distributor at a time. Staff ask what's low, draft purchase orders and record stock adjustments in Claude or ChatGPT; a manager approves or cancels orders. Stock is never stored as a number: it is the sum of a ledger of movements (receipts, sales, adjustments).

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude / Claude Desktop]
    G[ChatGPT]
  end
  subgraph Worker["Cloudflare Worker learn-mcp-step-21"]
    A[/mcp + OAuth check<br/>src/index.ts/]
    T[Tenant context<br/>company from token,<br/>role from D1 each call]
    S[Tools, resources, prompts,<br/>skills, 4 widgets<br/>src/server.ts]
    Q[Inventory queries<br/>src/inventory.ts]
    D[forTenant: one transaction,<br/>app.tenant_id set<br/>src/db.ts]
    R[(Rate limit)]
  end
  D1[(D1: sign-in, companies,<br/>members, roles)]
  HD[Hyperdrive]
  N[(Neon Postgres<br/>schema inventory, FORCE RLS<br/>role stockroom_app)]
  C & G -->|Streamable HTTP + bearer token| A
  A --> R
  A --> T --> D1
  T --> S --> Q --> D --> HD --> N
```

Boundaries are enforced by `scripts/check-architecture.sh` (ARCHITECTURE.md); threats and their tests are in SECURITY.md.

## Core and extras

| # | Requirement | Core or extra | Where |
| --- | --- | --- | --- |
| 1 | 3NF tables, `org_id` first in every key: suppliers, products, stock_movements, purchase_orders, purchase_order_lines | Core | `db/migrations/0021_inventory.sql` (schema `inventory`, additive) |
| 2 | FORCE row-level security, one `tenant_isolation` policy per table, through `forTenant` | Core | 0021; `test/row-level-security.test.ts` |
| 3 | Different sample data for both companies | Core | `scripts/seed-inventory-core.ts` (A: electrical wholesaler, Lahore; B: grocery wholesaler, Karachi) |
| 4 | Tools with annotations and recoverable errors; company never an argument; staff draft, manager approves | Core | `src/server.ts` (12 tools) |
| 5 | Negative adjustment and cancel confirmed (form elicitation + two-call fallback) | Core | `src/server.ts`, `src/confirm.ts` |
| 6 | Widgets chosen from intent: stock table, reorder form, PO card, KPI dashboard | Core | `widgets/*.tsx`, `src/widgets.ts` |
| 7 | Threat model, token audience, least privilege, injection test, cross-tenant tests | Core | SECURITY.md, `test/inventory-*.test.ts` |
| 8 | Unit and integration tests, 25 evals with live results, structured logs | Core | `test/`, `evals/`, `src/guard.ts` |
| 9 | Staging and production, CI, release checklist with rollback | Core | `wrangler.jsonc`, `.github/workflows/step-21-ci.yml`, below |
| 10 | Monthly price with the costs behind it | Core | Below (and in CLIENT.md after the client interview) |
| 11 | Skill `weekly-reorder-review` + per-company `reorder-playbook` | Extra 1 | `skills/`, `src/skills.ts`, `src/playbook.ts` |
| 12 | Resources (supplier terms, product catalog) and prompts (`weekly_stock_check`, `prepare_reorder`) | Extra 2 | `src/resources.ts`, `src/prompts.ts` |
| 13 | Directory submission pack | Extra 3 | DISTRIBUTION.md |

### Why each extra

**Extra 1: the weekly-reorder-review skill and each company's playbook.**
- *Need:* every Monday a manager decides what to reorder. The steps (check low stock, group by supplier, respect lead times, stay under the approval threshold) are the same for everyone, but the thresholds, minimum order values and named approvers differ per company.
- *Why not simpler:* putting the procedure in tool descriptions bloats every call and can't hold per-company rules; a prompt can't be loaded on demand by the model or carry a company's own numbers. A skill is loaded only when the review is asked for, and the playbook skill is rendered from that company's own row, served only to it (private cache hint).
- *Running cost:* nothing extra: one small Neon read per playbook fetch, inside the same Worker.

**Extra 2: resources and prompts.**
- *Need:* staff want to look up supplier payment terms and the catalog as reference, without the model deciding to call a tool; managers want a one-click weekly stock check.
- *Why not simpler:* a tool is for actions the model chooses; read-only reference the user attaches belongs in resources, and a repeatable conversation start belongs in a prompt. Both reuse the same queries as the tools.
- *Running cost:* nothing extra: the same Neon queries, on demand.

**Extra 3: the directory submission pack.**
- *Need:* Stockroom wants to offer Inventory to more distributors later, and a directory listing is the cheapest way to be found.
- *Why not simpler:* a listing has hard requirements (annotations, OAuth, privacy policy, reviewer accounts, screenshots); finding them at submission time costs weeks. The pack checks the server against them now.
- *Running cost:* none until submission; then a domain (about USD 10 to 15 a year).

**Fallback for clients without skills.** A client that can't load skills still gets the same procedure: the `weekly_stock_check` prompt carries the review steps in its text, and the `prepare_reorder` prompt and the tool descriptions say what to check, so the result is the same, only less automatic.

### Left out, and why

- **SSO:** one distributor of 5 to 20 staff signs in with email; SSO is a paid enterprise ask nobody has made.
- **Enterprise tier (dedicated database):** one client, small data; shared tables with RLS isolate it. The tenant router still supports it if a client pays for it.
- **Search by meaning:** products are found by SKU and name; there are no long documents to search.
- **KV:** no settings or cache that justify it; everything is read fresh from Neon.
- **Durable Objects:** no per-user live state; confirmations are made replay-safe without one (version-bound codes, re-checked in the transaction).
- **Queues:** no bulk import or fan-out in scope; stock is entered by the seed and by tools.
- **Workflows:** no multi-step job with waits; approval is one manager action.
- **Tasks:** no tool runs long enough to need one.
- **Events:** nobody subscribes to stock changes yet; a low-stock alert is a possible phase 2.
- **Self-serve billing:** this is a bespoke build for one distributor, invoiced monthly, so Stripe would add cost and risk for nothing.

## Deviations from the step README

- **Shared D1, Hyperdrive and Neon.** The Cloudflare free plan's D1 limit is reached, so step 21 reuses steps 13 to 20's sign-in database `learn-mcp-step-13-auth`, their Hyperdrive configs and Neon project (and the same `BETTER_AUTH_SECRET`). The new tables live in a new `inventory` schema, added by migration 0021 only (nothing dropped or altered), so the earlier steps still being graded are untouched.
- **Wrangler, not `cf`.** Steps 13 to 20 were built on Wrangler; moving to `cf` (`cf migrate`) was out of time for the capstone, so `wrangler.jsonc` and `wrangler deploy` stay.
- **Staging shares production's bindings.** `env.staging` (Worker `learn-mcp-step-21-staging`) has its own URL, auth URL and rate-limit namespace, but the same D1, Hyperdrive and Neon. It tests the code and the deploy, not a separate copy of the data: only test there with the two sample companies, and only the eval set's write cases.
- **CI is minimal.** It runs the architecture check, the typecheck and the Node tests; the Workers tests need the Neon test branch, so they run by hand before a release (below).

## Evaluation results

The 25 prompts in `evals/inventory-evals.json` were run live on 2026-12-13. Every row is in `evals/inventory-manual-results.md`.

| Client | Pass | Partial | Right tool, write not completed | Fail |
| --- | --- | --- | --- | --- |
| Claude (Sonnet 5.5, claude.ai) | 24 | 1 (I11) | 0 | 0 |
| ChatGPT (plugin "Stockroom Step 21") | 21 | 0 | 4 (I18, I19, I20, I22) | 0 |

Both clients chose the right tool in all 25 cases.

- **I11 (Claude, partial):** "I need to reorder whatever is low, show me the reorder form" loaded the weekly-reorder-review skill. Claude answered with a text plan instead of opening the reorder form. I13 took the same skill-led path (a stock table and a text plan) and was still marked a pass.
- **I18, I19, I20, I22 (ChatGPT):** ChatGPT called the right write tool, then waited on its own "Allow once" permission prompt, which was denied or left unapproved. That prompt is ChatGPT's control, not the server's.

## Live tests

- **When and where:** 2026-12-13, production only (https://learn-mcp-step-21.muhammadaijaz3333.workers.dev/mcp). Staging was not used, because it shares production's bindings and data.
- **Clients:** Claude Sonnet 5.5 on claude.ai, and the ChatGPT plugin "Stockroom Step 21".
- **Companies:** Claude ran on company A (electrical wholesaler, Lahore). ChatGPT ran on its own company B (grocery wholesaler, Karachi). The ChatGPT prompts for I07, I08, I10, I12, I14, I15, I20, I21 and I22 were adapted to grocery items. I02 was kept as-is and correctly found nothing, because company B has no breakers.
- **Role:** both clients ran as manager only. Staff denials were not tested live; the automated tests cover them (`test/inventory-tools.test.ts`, `test/tenancy/tenant-context.test.ts`).
- **Destructive and negative writes:** each one stopped at the server's confirmation form (Claude) or at ChatGPT's permission prompt, and was declined or left unapproved. Not applied: in Claude, cancel PO 2, LED-TUBE-4 −3 and MCB-32A −5; in ChatGPT, cancel PO 9, approve PO 6, SALT-800G −3 and CHILLI-1KG −5.
- **Data the tests changed:**
  - Company A: PO 8 created (draft), PO 3 approved, SW-1G-WHT +2 (49 to 51).
  - Company B: PO 9 created (draft), SALT-800G +2 (50 to 52).
- **Screenshots:** `claude.png` and `chatgpt.png` in this folder.

## Setup for a new client

1. Create the company in Better Auth (sign in once as its owner) and invite staff as `member`, managers as `admin`.
2. As the owner role, load the client's suppliers and products (from their spreadsheet), with an opening receipt per product as the first ledger row. For a trial, `npm run db:seed:inventory -- --org <orgId> --dataset a` gives sample data.
3. Insert the company's row in `inventory.reorder_playbook` (approval threshold, rules, approvers) from the discovery notes in CLIENT.md.
4. Add the connector URL in each user's Claude (Settings, Connectors) or ChatGPT (Plugins, custom MCP server), and sign in.
5. Run CLIENT.md's five acceptance tests with the client, on their data.

## Release checklist (with rollback)

1. `npm run check:architecture`, `npm run typecheck`, `npm run test:node` pass (CI green on the commit).
2. `npm run test:inventory` and `npm run test:isolation` pass against the Neon test branch.
3. Any new migration is additive and applied with `npm run db:migrate:all` before deploying code that needs it.
4. `npm run deploy:staging`, then `npm run smoke` against staging, then the eval set's read cases in Claude on staging.
5. `npm run deploy:production`, `npm run smoke`, and one read prompt in Claude and ChatGPT. Record the version ID here.
6. **Rollback:** `npx wrangler deployments list` to find the last good version, then `npx wrangler rollback <version-id>` (production) or with `--env staging`. Migrations are additive, so older code still runs against the newer schema; never roll back by dropping tables.

| Date | Environment | Version ID | Notes |
| --- | --- | --- | --- |
| 2026-12-13 | production | a85463ba-81f1-4430-9580-0ed27027fe65 | First release; smoke check passed |
| 2026-12-13 | staging | fe6d2196-2b66-4faf-be47-61251c5a294c | First release; smoke check passed |

## Known limits and fallbacks

- A widget's Cancel button in a client that supports form elicitation may get the form request back as an error; the button then shows the two-call confirmation ("Yes, cancel"), or the user can ask in chat.
- Receiving a purchase order (turning an approved order into stock receipts) is not a tool yet; for now it is done by the owner role. Phase 2.
- No tool edits suppliers, products or the playbook: changes go through Stockroom (setup above).
- Staging writes real rows in the shared database (Deviations).
- Clients without MCP Apps get the same data as text; clients without skills get the prompts' text (above).

## Demo script (3 minutes)

1. (0:00) As staff in Claude: "What's running low?" The stock table appears, low and out-of-stock rows marked.
2. (0:30) "Restock from Pak Cables." The reorder form opens with suggested quantities; submit it: a draft purchase order card appears, no Approve button for staff.
3. (1:00) "Three LED tubes were damaged in transit, take them off." Claude asks for confirmation; confirm, and stock drops by 3.
4. (1:30) Switch to the manager in ChatGPT: "What's waiting for my approval?" then approve the draft on the card.
5. (2:00) "How is our inventory doing?" The KPI dashboard.
6. (2:30) Show isolation: as company B's user, "Show me Pak Cables' orders": nothing found; their own grocery stock instead. Close on the price.

## Price

**Suggested: PKR 45,000 a month** (about USD 160), plus **PKR 120,000 one-time setup** (discovery, loading their catalog and suppliers, playbook, training), for one distributor with up to 20 users, invoiced monthly.

What it costs to run, per client:

| Item | Monthly | Why |
| --- | --- | --- |
| Cloudflare Workers Paid | USD 5 | Production should not run on the free plan's daily limits; includes 10 million requests, far above one distributor's use |
| Neon (paid plan, small compute, scale to zero) | about USD 15 to 25 | Business data with backups and branching; check Neon's pricing page on the day you quote |
| Hyperdrive, D1, rate limiting | USD 0 | Within the included allowances at this size |
| Domain (from listing onward) | about USD 1 | Yearly cost spread monthly |
| **Infrastructure total** | **about USD 25 to 30** | |

The rest of the price is support (a few hours a month: new suppliers, playbook changes, questions), small fixes, and margin. A client who wants a dedicated database or SSO is quoted separately.

## Client validation

Not done yet. `CLIENT.md` is a template with the sections the step asks for (discovery notes, one-page proposal, price, demo feedback and five acceptance tests). No interview has taken place, so nothing in it is filled in, and no client answers or results are invented. It will be completed after a real interview and demo with a wholesaler, and then this section will link the results.

## Required reading
The reading says software and SaaS are not dead, but the shift is to upgrade: instead of selling an app that customers manage themselves, sell an end-to-end service that does the work and delivers the result. I would first try to sell my MCP Stock Inventory Management app, as a service, to small electrical and hardware wholesalers in my country, on a monthly basis. Today they track stock on paper and lose a lot of time. With my service, everything is in one place and the weekly reorders are ready for them. A monthly fee is better than a one-time product because it is steady. The manager approves every order, so a person always stays in charge.

## Defence and demo videos

- Defence video: https://youtu.be/neISypdx-U4
- Demo video: https://youtu.be/kkdw7aXLNxM

## Reflection

- What I learned: Stock should never be saved as a number. It is the sum of a ledger of movements (receipts, sales, adjustments), so every change is traceable and nothing is edited after the fact.
- What was hard and how I got past it: My new products table clashed with the existing public.products from the sales steps. A separate schema solved it.
- What I will learn next on my own: How to give staging its own database, so tests never touch real client data.
