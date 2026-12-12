https://learn-mcp-step-19.muhammadaijaz3333.workers.dev/mcp

# Step 19 notes: Generative UI, an intent-driven sales dashboard

## How it was built

- **Copied from step 18** (source and config only; not NOTES.md, TEST-PLAN.md, RELEASE.md, evals/manual-results.md, screenshots, node_modules or .dev.vars) and renamed to `learn-mcp-step-19` everywhere (Worker name, server name and version 0.19.0, BETTER_AUTH_URL, queue and Workflow names, the confirmation key's salt).
- **One production environment.** Step 18's `env.staging` block, the staging queue names in `src/import-consumer.ts` and `src/event-publisher.ts`, and the `deploy:staging`, `versions:staging` and `rollback:staging` scripts are gone. `npm run deploy` builds the widgets and runs `wrangler deploy`. Step 18's `evals/release-gate.json` (its CI eval gate) was not carried over.
- **Own resources:** KV namespace `learn-mcp-step-19-settings`, queues `learn-mcp-step-19-order-imports`, `learn-mcp-step-19-events` and their `-dlq` dead-letter queues, Workflow `learn-mcp-step-19-sales-report`, rate-limit namespace `1019`.
- **BETTER_AUTH_SECRET** was set with `npm run set-auth-secret` (`scripts/set-auth-secret.ts`), which copies the value from step 17's `.dev.vars` into `wrangler secret put` on standard input, without printing it. It must be the same value as steps 13 to 18 because they share one D1 database.
- **Widget library** (`widgets/lib.tsx`): `KpiCard`/`KpiGrid`, `DataTable`, `ColumnChart`, `RankBars`, `Field`/`FormActions`, `ReportSection` and `Notice`, with plain-value props and the host's theme through `styles.css`. Every value is rendered as text by React; nothing builds HTML from data, and no widget call ever carries a company (the company always comes from the verified token). The sales chart, orders table and order form now use it, and three new widget pages are built only from it: `kpi-card`, `sales-forecast` and `city-performance`.
- **Three new read-only tools** (in `src/server.ts`, queries in `src/dashboard.ts`, all through `forTenant()` in a READ ONLY transaction, `readOnlyHint: true`, strict inputs with no company or user field): `get_kpi_summary` (KPI cards, with a comparison period), `get_sales_forecast` (a straight-line trend fitted to past monthly revenue, labelled as an estimate) and `get_city_performance` (revenue by customer city, weakest or strongest first). No existing tool was renamed or changed.
- **Skill:** `monthly-sales-review` 1.1.0 adds a "Dashboard intents" table that maps each intent to its tools and widgets, and puts the KPI cards into the monthly review.
- **Evals:** `evals/dashboard-evals.json` (20 prompts, expected tool and widget) and `evals/dashboard-manual-results.md` (to fill in for claude.ai and ChatGPT).

## The 10 intents

| # | Intent (example) | Tool(s) | Skill | Widget(s) |
| --- | --- | --- | --- | --- |
| 1 | Last quarter's sales ("how did we do last quarter?") | `get_kpi_summary`, then `get_sales_summary` by month | monthly-sales-review | KPI cards + sales chart |
| 2 | Top customers | `get_sales_summary` `group_by: customer` | monthly-sales-review | sales chart (ranking) |
| 3 | Orders this week | `list_orders` (Monday to today) | monthly-sales-review | orders table |
| 4 | Sales forecast | `get_sales_forecast` | monthly-sales-review | sales forecast chart |
| 5 | Best-selling products | `get_sales_summary` `group_by: product` | monthly-sales-review | sales chart (ranking) |
| 6 | Low-performing city | `get_city_performance` `order: lowest_first` | monthly-sales-review | sales by city table |
| 7 | Order form | `open_order_form` | monthly-sales-review | order form |
| 8 | Report progress | `view_report_progress` (or `generate_sales_report`) | monthly-sales-review | report progress |
| 9 | Month vs month | `get_kpi_summary` with `compare_from`/`compare_to` | monthly-sales-review | KPI cards |
| 10 | Company settings | `get_company_settings` | monthly-sales-review | none (a short text answer) |

## Deviations

- **Shared D1, Hyperdrive and Neon.** Step 19 binds step 13's D1 database (`learn-mcp-step-13-auth`) and step 11's and step 10's Hyperdrive configs, so it uses the same Neon branch as steps 11 to 18. The free plan's D1, Hyperdrive and Neon branch slots are all used. Step 19 adds no migrations (its new tools only read existing tables), so nothing earlier changes.
- **Still on Wrangler, not the Cloudflare CLI.** The step keeps `wrangler.jsonc` and `wrangler deploy`; `cf migrate` was not run.
- **No CI workflow for this step.** The new tests were run locally (see below); there is no `.github/workflows/step-19-ci.yml`.
- **No staging environment** (step 18 had one): step 19 is production only.

## Live tests

- Both clients were tested on 2026-12-13 against the production Worker `learn-mcp-step-19`, with the 20 prompts in `evals/dashboard-evals.json`, each in a new chat. Full results: `evals/dashboard-manual-results.md`.
- **claude.ai (Sonnet 5.5):** 18 pass, 2 partial, 0 fail.
- **ChatGPT (model not shown in the app):** 14 pass, 6 partial, 0 fail.
- Why the partials happened:
  - D10: neither client opened the sales chart; both answered in text (Claude used `answer_business_question`), with the right answer.
  - D03, D04 and D09 (ChatGPT): ChatGPT answered in its own text without opening the sales chart.
  - D15: a new chat has no earlier run code, so both clients asked for it and called no tool.
  - D01 (ChatGPT): only the KPI cards were shown, not the sales chart.
- `npm run test:dashboard` passed 18 of 18 locally.
- ChatGPT was connected as a member of the same company Claude used, so both saw the same data (371 orders).
- The ChatGPT plugin is now named "Stockroom Step 19". It was first created as "Stockroom Step 20" by mistake and then renamed. The screenshots (`claude.png`, `chatgpt.png`) were taken after the rename.
- Deviations (shared D1 and Neon, Wrangler instead of `cf`, no CI workflow, no staging) are listed under **Deviations** above.

## What is only proven by tests

- Run and passing: `npm run typecheck` (Worker and widgets), `npm run check:architecture` (R1 to R7), and `npm run test:widgets-node` (14 tests: every library piece renders page-code names such as `<img src=x onerror=...>` as escaped text; no widget source uses `dangerouslySetInnerHTML` or `innerHTML`; the period and comparison date rules).
- Run locally and passing (18 of 18): `test/dashboard.test.ts` (`npm run test:dashboard`) in the Workers runtime against the Neon test branch: the new tools are read-only, linked to their widgets and take no company; KPI totals agree with `get_sales_summary`; month-vs-month comparisons; forecast months; city shares; and the cross-tenant cases (company B never sees company A's months, forecast, totals or planted page-code city).
- The full suite (about 32 minutes) was not run for this step. `test/sales-tools.test.ts`, `test/widgets.test.ts` and `test/skills.test.ts` were updated for the new tools, widgets and skill version.
- Only the claude.ai and ChatGPT runs can prove that the model picks the right widget for each intent: `evals/dashboard-manual-results.md`.

## Where generative UI helped, and where a fixed UI is better

Helped:
The KPI cards and charts made a question like "how did last month go?" readable at a glance.
The order form made it easy to pre-fill a customer, product and quantity.
Both Claude and ChatGPT showed the same widgets.

Fixed UI would be better:
Claude and ChatGPT sometimes answered in text and never opened the chart (D10, and ChatGPT on D03, D04 and D09). You can't force a chat to use a widget.
A new chat has no earlier report code (D15), so a fixed page that remembers state would be easier.

## Reflection

What I learned: The chat picks a widget from it's tool and the widget description.
What was hard and how I got past it: The plugin name mixup, I fixed it by changing the name.
What I will learn next on my own: I'll learn testing the widgets on mobile next. 
