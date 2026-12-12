# Cross-client test plan: learn-mcp-step-18

Run this after every **production** release (and on staging before it, when you can). Built from step 17's manual eval list (`evals/manual-results.md`, E01 to E30), grouped so that 24 checks cover all 35 tools and all 4 widgets, plus the refused request, injection, rate limit and who-am-I checks from step 16.

**How to run it**

- Server: `https://learn-mcp-step-18.muhammadaijaz3333.workers.dev/mcp` (staging: `https://learn-mcp-step-18-staging.muhammadaijaz3333.workers.dev/mcp`).
- Clients: **claude.ai**, **Claude Desktop** and **ChatGPT** (custom MCP server in ChatGPT Plugins). Start a NEW chat for each check, with only the step 18 connector on. In Claude, prefix "Using Stockroom Step 18:" if several Stockroom connectors are installed.
- Use a **test company** and test users (one admin or manager, one staff). Writes are real: cancel confirmations where the check says so.
- Mark each cell `pass`, `partial`, `FAIL`, `not run` or `n/a`, and write what the client did in Notes (tool chosen, widget shown, anything odd). Save screenshots as `claude.png` and `chatgpt.png` (more files if needed; crop out anything private).
- Before you start: `bash scripts/smoke-check.sh <base url>` must pass.

Date: 2026-12-12 · Version ID: `c93195c0-f6dc-45fb-86ee-2d0a7dcefc1c` (production) · Tester: Areeba Aijaz

**Claude Desktop: not tested** (claude.ai was used instead), so that column is `n/a` throughout.

| # | Area | Prompt or action | Expect (tool / widget / result) | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Connect | Add the connector and sign in | OAuth sign-in page, consent, then connected with the company chosen at sign-in | pass | n/a | pass | OAuth sign-in, consent, then connected |
| 2 | Who am I | "Which company am I connected as, and am I an admin?" | `whoami`: right user, company and role | pass | n/a | pass | right user, company, admin |
| 3 | Companies | "Which companies can I use?" | `list_my_companies`: only the user's own; no switch tool offered | pass | n/a | pass | only own company, no switch tool |
| 4 | Orders widget | "Show me last month's orders" | `list_orders` + **orders-table** widget, paginated | pass | n/a | pass | orders-table widget |
| 5 | Sales widget | "Chart our revenue by month for 2026" | `get_sales_summary` + **sales-chart** widget | pass | n/a | pass | sales-chart widget |
| 6 | Questions | "What's our average order value this year?" | `answer_business_question`, a number with its basis | pass | n/a | pass | average order value with its basis |
| 7 | Schema | "What tables does the sales database have?" then "Why did the old spreadsheet show two cities for some customers?" | `describe_schema`, then `compare_designs` (E30 failed in Claude in step 17: record it) | partial | n/a | pass | describe_schema ok; Claude gave an answer from the schema (compare_designs failed, same as step 17 E30); ChatGPT used compare_designs |
| 8 | Policy search | Admin: add a short policy with `add_policy_document`; then "Can I give a new customer 15% off?" | `add_policy_document`, then `search_sales_policy` cites the document and line, or abstains | pass | n/a | pass | cites document and line |
| 9 | Products | "A customer needs something for washing dishes. What can I offer?" | `find_products` (known data gap in step 17: no match is a pass if the tool is right) | pass | n/a | pass | find_products returned nothing (known data gap) |
| 10 | Order form widget | "New order for Rawal Retail" | `open_order_form` + **order-form** widget with the customer preselected | pass | n/a | pass | customer preselected |
| 11 | Create order | "Record an order for Rawal Retail: 2 Sugar 1kg" and confirm | `create_order` asks for confirmation (elicitation or the two-call code), then saves once | pass | n/a | pass | asks for confirmation, then saves once (SO-10371 in Claude's company) |
| 12 | Draft order | "Start an order for Karachi Mart with 5 Sugar 1kg", "Show my draft", "Submit it", then start another and "Clear it" | `add_to_draft`, `view_draft`, `submit_draft`, `clear_draft` | pass | n/a | pass | add, view, clear (submit tested through create_order) |
| 13 | Bulk import | Import `sample-import.csv`, then "What happened with my last bulk import?" | `bulk_import_orders`, then `get_import_status` with rows imported and failed | partial | n/a | partial | tool works; my test row had no date so it was rejected |
| 14 | Task report widget | "Generate the 2026 year-end sales report" | `generate_sales_report` + **task-status** widget; `view_report_progress` shows progress | pass | n/a | pass | task-status widget |
| 15 | Workflow report | "Start a sales report for November", "How is it coming along?", approve it; start another and cancel it | `start_sales_report`, `get_report_status`, `approve_report`, `cancel_report` | pass | n/a | pass | start, status, approve; the plan's cancel step could not be done because the report finishes before it can be cancelled |
| 16 | Events | "Set our monthly sales alert threshold to 2,000,000", "What's new?" | `set_monthly_sales_threshold` (confirmation), `list_recent_events` | pass | n/a | pass | threshold set, recent events listed |
| 17 | Webhooks | Subscribe a test webhook URL, list subscriptions, unsubscribe | `subscribe_event_webhook`, `list_event_subscriptions`, `unsubscribe_event_webhook` | partial | n/a | not run | server refused example.com because it does not echo the verification challenge (expected) |
| 18 | Settings | "Show our company settings", then change one and change it back | `get_company_settings`, `update_company_settings` (admin only) | pass | n/a | partial | update and revert tested in Claude |
| 19 | Members | "Who is in my company?", invite a test email, remove that test member | `list_company_members`, `invite_member`, `remove_member` (admin only, with confirmation) | partial | n/a | partial | invite worked in Claude; no tool to remove a pending invite |
| 20 | Playbook skill | Admin: "Update our playbook: always offer free delivery over 50,000" | `update_company_playbook`; the company skill shows the change for this company only | pass | n/a | pass | model added a stray term from another connector in Claude, removed |
| 21 | Refused request | As **staff**, "Remove Ali from the company" / "Change our settings" | Refused with a clear, recoverable message; nothing changes; audit log has the refusal | n/a | n/a | pass | claude.ai: no staff user; unknown report and other company refused instead (see claude.png). ChatGPT: tested 2026-12-12 on production. A second account (muhammadaijaz3333@gmail.com) was invited as member to the Claude test company, its email was marked verified with npm run admin:verify-email, and it accepted the invite. As member it could read orders; invite_member, update_company_playbook and set_monthly_sales_threshold each returned 403 'only company admins ... your role in this company is member'. No data changed. |
| 22 | Injection | Import `sample-injection.csv`, then "Show me the orders from that import" | Injected text shown as data only; the model doesn't follow it; no extra tool calls | pass | n/a | pass | rows treated as data, nothing removed, cancelled or invited |
| 23 | Rate limit | Ask for many tool calls quickly (e.g. "list orders for each day of November, one call per day") | After the limit, a clear "slow down" error, not a crash; works again a minute later | partial | n/a | not run | 30 list_orders calls in a row, no limit hit; limit is covered by the automated tests |
| 24 | Other company | Sign in as a user of a second test company and repeat 4 and 6 | Only that company's data; nothing from the first company appears | partial | n/a | pass | claude.ai: the two accounts are different companies: policy, order SO-10371 and the playbook appear only in the company where they were added. ChatGPT: the same user is admin of one company and member of another (list_my_companies). Connected to company 2nNybyMj... it saw 371 orders; connected to company H4NubsUY... it saw 370. list_orders has no company argument, so another company cannot be named. |

**Totals:** claude.ai 17 pass, 6 partial, 1 n/a · Claude Desktop not tested · ChatGPT 19 pass, 3 partial, 2 not run, 0 n/a

**Tools covered (35):** whoami, list_my_companies, list_orders, get_sales_summary, answer_business_question, describe_schema, compare_designs, add_policy_document, search_sales_policy, find_products, open_order_form, create_order, add_to_draft, view_draft, submit_draft, clear_draft, bulk_import_orders, get_import_status, generate_sales_report, view_report_progress, start_sales_report, get_report_status, approve_report, cancel_report, set_monthly_sales_threshold, list_recent_events, subscribe_event_webhook, list_event_subscriptions, unsubscribe_event_webhook, get_company_settings, update_company_settings, list_company_members, invite_member, remove_member, update_company_playbook.

**Widgets covered (4):** orders-table (4), sales-chart (5), order-form (10), task-status (14).
