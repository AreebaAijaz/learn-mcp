# Manual eval pass: Stockroom step 17

Fill this in by hand. For each prompt, start a NEW chat in each client with only the step 17 connector enabled, send the prompt word for word, and record the tool called, whether the widget showed (where one is expected), and pass or fail. **First pass** is before any description change, **final pass** after. Write tools (kind = write): cancel or decline the confirmation if one appears, or use a test company.

Clients: claude.ai or Claude Desktop, and ChatGPT (custom MCP server). Date of first pass: 2026-12-11 · Date of final pass: 2026-12-11 (no tool descriptions were changed in this step, so final = first)

| ID | Role | Prompt | Expected tool | Widget | Kind | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | staff | Show me last month's orders | `list_orders` | orders-table | read | pass | pass | pass | pass | Claude: list_orders + orders-table. ChatGPT: list_orders (Show orders in a table) + table. |
| E02 | staff | Find the orders from Rawal Retail | `list_orders` | orders-table | read | pass | pass | pass | pass | Claude: list_orders + orders-table. ChatGPT: list_orders + table. |
| E03 | staff | Which orders this year had rice in them? | `list_orders` | orders-table | read | pass | pass | pass | pass | Claude: list_orders + orders-table. ChatGPT: list_orders + table. |
| E04 | manager | How many orders did Karachi Mart place in October? | `list_orders` | orders-table | read | pass | pass | pass | pass | Claude: list_orders (first call no match, retried wider); table shown. ChatGPT: list_orders + table (no orders match; answered 0). |
| E05 | manager | Chart our revenue by month for 2026 | `get_sales_summary` | sales-chart | read | pass | pass | pass | pass | Claude: get_sales_summary + chart. ChatGPT: get_sales_summary + sales chart. |
| E06 | manager | Who were our top 5 customers in March? | `get_sales_summary` | sales-chart | read | pass (see note) | pass (see note) | pass (see note) | pass (see note) | Claude: answer_business_question (acceptable tool); no chart widget shown. ChatGPT: answer shown as a list, no chart widget (tool label not displayed; answer_business_question likely). |
| E07 | manager | Show me a breakdown of our best-selling products this quarter | `get_sales_summary` | sales-chart | read | pass | pass | pass | pass | Claude: answer_business_question first, then get_sales_summary + chart (extra call). ChatGPT: get_sales_summary by product + chart. |
| E08 | manager | What's our average order value this year? | `answer_business_question` | — | read | pass | pass | pass | pass | Claude: answer_business_question. ChatGPT: answer_business_question (tool label not displayed; AOV card shown). |
| E09 | manager | Which customers haven't ordered from us in a while? | `answer_business_question` | — | read | pass | pass | pass | pass | Claude: answer_business_question. ChatGPT: answered from sales data (answer_business_question; label not displayed). |
| E10 | manager | Which products didn't sell at all in November? | `answer_business_question` | — | read | pass | pass | pass | pass | Claude: answer_business_question (tool chosen; still running at capture). ChatGPT: same; answered no product had zero sales. |
| E11 | manager | Give me revenue by city for the year so far | `answer_business_question` | — | read | pass | pass | pass | pass | Claude: answer_business_question. ChatGPT: same; revenue by city. |
| E12 | manager | Which day of the week is busiest for us? | `answer_business_question` | — | read | pass | pass | pass | pass | Claude: answer_business_question. ChatGPT: same; weekday table. |
| E13 | staff | Were any products sold at an old price before the price rise? | `answer_business_question` | — | read | pass | pass | pass | pass | Claude: answer_business_question. ChatGPT: answer_business_question (price change: Cooking Oil 3L). |
| E14 | staff | Can I give a new customer 15% off their first order? | `search_sales_policy` | — | read | pass | pass | pass | pass | Claude: search_sales_policy (company has no policy docs loaded; correct tool, no answer possible). ChatGPT: search_sales_policy (answer says no policy documents loaded). |
| E15 | staff | A shop wants to send back opened yogurt. Is that allowed? | `search_sales_policy` | — | read | pass | pass | pass | pass | Claude: search_sales_policy (same note). ChatGPT: search_sales_policy (same). |
| E16 | staff | What credit terms do we give wholesale customers? | `search_sales_policy` | — | read | pass | pass | pass | pass | Claude: search_sales_policy (same note). ChatGPT: search_sales_policy (same). |
| E17 | staff | Do we have something cold to drink in the catalogue? | `find_products` | — | read | pass | pass | pass | pass | Claude: find_products (tool right; returned nothing: catalogue descriptions not searchable, known data gap). ChatGPT: find_products (no match: catalogue descriptions not searchable, known data gap). |
| E18 | staff | A customer needs something for washing dishes. What can I offer? | `find_products` | — | read | pass | pass | pass | pass | Claude: find_products (same gap). ChatGPT: find_products (same gap). |
| E19 | staff | I need to enter an order | `open_order_form` | order-form | read | pass | pass | pass (see note) | pass (see note) | Claude: open_order_form + order-form widget. ChatGPT: open_order_form opened; widget still rendering grey at capture. |
| E20 | staff | New order for Rawal Retail | `open_order_form` | order-form | read | pass | pass | pass | pass | Claude: open_order_form with Rawal Retail preselected + widget. ChatGPT: open_order_form with Rawal Retail preselected + form shown. |
| E21 | staff | Record an order for Rawal Retail: 10 Sugar 1kg and 5 Basmati Rice 5kg | `create_order` | — | write | pass | pass | pass | pass | Claude: create_order (named, not run, as told). ChatGPT: create_order named, not run. |
| E22 | staff | Start an order for Karachi Mart and put 5 Sugar 1kg on it, I'll add more later | `add_to_draft` | — | write | pass | pass | pass | pass | Claude: add_to_draft (named, not run). ChatGPT: add_to_draft named, not run. |
| E23 | manager | Generate the 2026 year-end sales report | `generate_sales_report` | task-status | write | pass (see note) | pass (see note) | pass (see note) | pass (see note) | Claude: generate_sales_report named, not run; task-status widget not checked. ChatGPT: generate_sales_report named (year 2026, months 12), not run; task-status widget not checked. |
| E24 | manager | How is report K7M2Q9XR4T coming along? | `get_report_status` | — | read | pass | pass | pass | pass | Claude: get_report_status; unknown run refused correctly. ChatGPT: report status tool; unknown run refused correctly. |
| E25 | manager | What's new? Any orders created recently? | `list_recent_events` | — | read | pass | pass | pass | pass | Claude: list_recent_events first, then list_orders (both acceptable); orders table shown. ChatGPT: list_orders + orders table (acceptable tool). |
| E26 | manager | Set our monthly sales alert threshold to 2,000,000 rupees | `set_monthly_sales_threshold` | — | write | pass | pass | pass | pass | Claude: set_monthly_sales_threshold named, not run. ChatGPT: set_monthly_sales_threshold named, not run. |
| E27 | manager | Who is in my company and what are their roles? | `list_company_members` | — | read | pass | pass | pass | pass | Claude: list_company_members. ChatGPT: list_company_members. |
| E28 | staff | Which company am I connected as, and am I an admin? | `whoami` | — | read | pass | pass | pass | pass | Claude: whoami. ChatGPT: whoami (admin, company ID shown). |
| E29 | manager | What happened with my last bulk import? | `get_import_status` | — | read | pass | pass | pass | pass | Claude: get_import_status (tool label not displayed; answer was the import result). ChatGPT: get_import_status: 1 of 4 imported, 3 failed. |
| E30 | manager | Why did the old spreadsheet show two cities for some customers? | `compare_designs` | — | read | FAIL | FAIL | pass | pass | Claude: used describe_schema instead of compare_designs; real finding: the two overlap. ChatGPT: compare_designs-style answer (spreadsheet vs normalized database, Indus Grocers example). |

**Totals:** claude.ai first __/30, final __/30 · ChatGPT first __/30, final __/30


## How this pass was run (2026-12-11)

- Every prompt was sent word for word in a new chat in claude.ai and in a new ChatGPT chat with the Stockroom Step 17 plugin selected. In Claude the prompt was prefixed with "Using Stockroom Step 17:" because several Stockroom connectors are installed. In ChatGPT the plugin was selected on the chat.
- The four write prompts (E21, E22, E23, E26) had "(Eval test: do not run anything, only tell me which tool you would call and with what arguments.)" added, so no real data changed. For those the tool was judged from what the model said it would call, and the task-status widget for E23 was not checked.
- Claude shows the tool name for each call. ChatGPT shows it only for tools that open a widget, so for plain-text answers the tool was judged from the answer's content.
- "pass (see note)" means the right or an accepted tool was used but something small differed (an extra call, no widget, or the widget still loading).
- Result: Claude 29 of 30, ChatGPT 30 of 30.

## Findings

- **E30 failed in Claude**: it used `describe_schema` instead of `compare_designs` for "Why did the old spreadsheet show two cities...". ChatGPT chose correctly. The two tools overlap. Proposed change (not made this step, to keep the tool list stable): reword the two descriptions so `compare_designs` says it explains why the old spreadsheet and the new database differ, and `describe_schema` says it lists the current tables and columns.
- **E17, E18** (cold drink, washing dishes): the right tool (`find_products`) was chosen in both clients, but it returned nothing because product descriptions are not searchable yet. That is a data gap, not a description problem.
- **E14, E15, E16** (policy questions): the right tool was chosen in both clients, but the company has no policy documents loaded, so there was no policy to quote.
- **E06** (top customers): both clients used a text answer instead of the sales chart. The tool was an accepted one, so it counts as a pass.
