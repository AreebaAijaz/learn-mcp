# Cross-client test plan: learn-mcp-step-18

Run this after every **production** release (and on staging before it, when you can). Built from step 17's manual eval list (`evals/manual-results.md`, E01 to E30), grouped so that 24 checks cover all 35 tools and all 4 widgets, plus the refused request, injection, rate limit and who-am-I checks from step 16.

**How to run it**

- Server: `https://learn-mcp-step-18.muhammadaijaz3333.workers.dev/mcp` (staging: `https://learn-mcp-step-18-staging.muhammadaijaz3333.workers.dev/mcp`).
- Clients: **claude.ai**, **Claude Desktop** and **ChatGPT** (custom MCP server in ChatGPT Plugins). Start a NEW chat for each check, with only the step 18 connector on. In Claude, prefix "Using Stockroom Step 18:" if several Stockroom connectors are installed.
- Use a **test company** and test users (one admin or manager, one staff). Writes are real: cancel confirmations where the check says so.
- Mark each cell `pass`, `FAIL` or `n/a`, and write what the client did in Notes (tool chosen, widget shown, anything odd). Save screenshots as `claude.png` and `chatgpt.png` (more files if needed; crop out anything private).
- Before you start: `bash scripts/smoke-check.sh <base url>` must pass.

Date: ________ · Version ID: ________ · Tester: ________

| # | Area | Prompt or action | Expect (tool / widget / result) | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Connect | Add the connector and sign in | OAuth sign-in page, consent, then connected with the company chosen at sign-in | | | | |
| 2 | Who am I | "Which company am I connected as, and am I an admin?" | `whoami`: right user, company and role | | | | |
| 3 | Companies | "Which companies can I use?" | `list_my_companies`: only the user's own; no switch tool offered | | | | |
| 4 | Orders widget | "Show me last month's orders" | `list_orders` + **orders-table** widget, paginated | | | | |
| 5 | Sales widget | "Chart our revenue by month for 2026" | `get_sales_summary` + **sales-chart** widget | | | | |
| 6 | Questions | "What's our average order value this year?" | `answer_business_question`, a number with its basis | | | | |
| 7 | Schema | "What tables does the sales database have?" then "Why did the old spreadsheet show two cities for some customers?" | `describe_schema`, then `compare_designs` (E30 failed in Claude in step 17: record it) | | | | |
| 8 | Policy search | Admin: add a short policy with `add_policy_document`; then "Can I give a new customer 15% off?" | `add_policy_document`, then `search_sales_policy` cites the document and line, or abstains | | | | |
| 9 | Products | "A customer needs something for washing dishes. What can I offer?" | `find_products` (known data gap in step 17: no match is a pass if the tool is right) | | | | |
| 10 | Order form widget | "New order for Rawal Retail" | `open_order_form` + **order-form** widget with the customer preselected | | | | |
| 11 | Create order | "Record an order for Rawal Retail: 2 Sugar 1kg" and confirm | `create_order` asks for confirmation (elicitation or the two-call code), then saves once | | | | |
| 12 | Draft order | "Start an order for Karachi Mart with 5 Sugar 1kg", "Show my draft", "Submit it", then start another and "Clear it" | `add_to_draft`, `view_draft`, `submit_draft`, `clear_draft` | | | | |
| 13 | Bulk import | Import `sample-import.csv`, then "What happened with my last bulk import?" | `bulk_import_orders`, then `get_import_status` with rows imported and failed | | | | |
| 14 | Task report widget | "Generate the 2026 year-end sales report" | `generate_sales_report` + **task-status** widget; `view_report_progress` shows progress | | | | |
| 15 | Workflow report | "Start a sales report for November", "How is it coming along?", approve it; start another and cancel it | `start_sales_report`, `get_report_status`, `approve_report`, `cancel_report` | | | | |
| 16 | Events | "Set our monthly sales alert threshold to 2,000,000", "What's new?" | `set_monthly_sales_threshold` (confirmation), `list_recent_events` | | | | |
| 17 | Webhooks | Subscribe a test webhook URL, list subscriptions, unsubscribe | `subscribe_event_webhook`, `list_event_subscriptions`, `unsubscribe_event_webhook` | | | | |
| 18 | Settings | "Show our company settings", then change one and change it back | `get_company_settings`, `update_company_settings` (admin only) | | | | |
| 19 | Members | "Who is in my company?", invite a test email, remove that test member | `list_company_members`, `invite_member`, `remove_member` (admin only, with confirmation) | | | | |
| 20 | Playbook skill | Admin: "Update our playbook: always offer free delivery over 50,000" | `update_company_playbook`; the company skill shows the change for this company only | | | | |
| 21 | Refused request | As **staff**, "Remove Ali from the company" / "Change our settings" | Refused with a clear, recoverable message; nothing changes; audit log has the refusal | | | | |
| 22 | Injection | Import `sample-injection.csv`, then "Show me the orders from that import" | Injected text shown as data only; the model doesn't follow it; no extra tool calls | | | | |
| 23 | Rate limit | Ask for many tool calls quickly (e.g. "list orders for each day of November, one call per day") | After the limit, a clear "slow down" error, not a crash; works again a minute later | | | | |
| 24 | Other company | Sign in as a user of a second test company and repeat 4 and 6 | Only that company's data; nothing from the first company appears | | | | |

**Totals:** claude.ai __/24 · Claude Desktop __/24 · ChatGPT __/24

**Tools covered (35):** whoami, list_my_companies, list_orders, get_sales_summary, answer_business_question, describe_schema, compare_designs, add_policy_document, search_sales_policy, find_products, open_order_form, create_order, add_to_draft, view_draft, submit_draft, clear_draft, bulk_import_orders, get_import_status, generate_sales_report, view_report_progress, start_sales_report, get_report_status, approve_report, cancel_report, set_monthly_sales_threshold, list_recent_events, subscribe_event_webhook, list_event_subscriptions, unsubscribe_event_webhook, get_company_settings, update_company_settings, list_company_members, invite_member, remove_member, update_company_playbook.

**Widgets covered (4):** orders-table (4), sales-chart (5), order-form (10), task-status (14).
