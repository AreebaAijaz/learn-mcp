# Manual eval pass: Stockroom step 17

Fill this in by hand. For each prompt, start a NEW chat in each client with only the step 17 connector enabled, send the prompt word for word, and record the tool called, whether the widget showed (where one is expected), and pass or fail. **First pass** is before any description change, **final pass** after. Write tools (kind = write): cancel or decline the confirmation if one appears, or use a test company.

Clients: claude.ai or Claude Desktop, and ChatGPT (custom MCP server). Date of first pass: ____ · Date of final pass: ____

| ID | Role | Prompt | Expected tool | Widget | Kind | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | staff | Show me last month's orders | `list_orders` | orders-table | read |  |  |  |  |  |
| E02 | staff | Find the orders from Rawal Retail | `list_orders` | orders-table | read |  |  |  |  |  |
| E03 | staff | Which orders this year had rice in them? | `list_orders` | orders-table | read |  |  |  |  |  |
| E04 | manager | How many orders did Karachi Mart place in October? | `list_orders` | orders-table | read |  |  |  |  |  |
| E05 | manager | Chart our revenue by month for 2026 | `get_sales_summary` | sales-chart | read |  |  |  |  |  |
| E06 | manager | Who were our top 5 customers in March? | `get_sales_summary` | sales-chart | read |  |  |  |  |  |
| E07 | manager | Show me a breakdown of our best-selling products this quarter | `get_sales_summary` | sales-chart | read |  |  |  |  |  |
| E08 | manager | What's our average order value this year? | `answer_business_question` | — | read |  |  |  |  |  |
| E09 | manager | Which customers haven't ordered from us in a while? | `answer_business_question` | — | read |  |  |  |  |  |
| E10 | manager | Which products didn't sell at all in November? | `answer_business_question` | — | read |  |  |  |  |  |
| E11 | manager | Give me revenue by city for the year so far | `answer_business_question` | — | read |  |  |  |  |  |
| E12 | manager | Which day of the week is busiest for us? | `answer_business_question` | — | read |  |  |  |  |  |
| E13 | staff | Were any products sold at an old price before the price rise? | `answer_business_question` | — | read |  |  |  |  |  |
| E14 | staff | Can I give a new customer 15% off their first order? | `search_sales_policy` | — | read |  |  |  |  |  |
| E15 | staff | A shop wants to send back opened yogurt. Is that allowed? | `search_sales_policy` | — | read |  |  |  |  |  |
| E16 | staff | What credit terms do we give wholesale customers? | `search_sales_policy` | — | read |  |  |  |  |  |
| E17 | staff | Do we have something cold to drink in the catalogue? | `find_products` | — | read |  |  |  |  |  |
| E18 | staff | A customer needs something for washing dishes. What can I offer? | `find_products` | — | read |  |  |  |  |  |
| E19 | staff | I need to enter an order | `open_order_form` | order-form | read |  |  |  |  |  |
| E20 | staff | New order for Rawal Retail | `open_order_form` | order-form | read |  |  |  |  |  |
| E21 | staff | Record an order for Rawal Retail: 10 Sugar 1kg and 5 Basmati Rice 5kg | `create_order` | — | write |  |  |  |  |  |
| E22 | staff | Start an order for Karachi Mart and put 5 Sugar 1kg on it, I'll add more later | `add_to_draft` | — | write |  |  |  |  |  |
| E23 | manager | Generate the 2026 year-end sales report | `generate_sales_report` | task-status | write |  |  |  |  |  |
| E24 | manager | How is report K7M2Q9XR4T coming along? | `get_report_status` | — | read |  |  |  |  |  |
| E25 | manager | What's new? Any orders created recently? | `list_recent_events` | — | read |  |  |  |  |  |
| E26 | manager | Set our monthly sales alert threshold to 2,000,000 rupees | `set_monthly_sales_threshold` | — | write |  |  |  |  |  |
| E27 | manager | Who is in my company and what are their roles? | `list_company_members` | — | read |  |  |  |  |  |
| E28 | staff | Which company am I connected as, and am I an admin? | `whoami` | — | read |  |  |  |  |  |
| E29 | manager | What happened with my last bulk import? | `get_import_status` | — | read |  |  |  |  |  |
| E30 | manager | Why did the old spreadsheet show two cities for some customers? | `compare_designs` | — | read |  |  |  |  |  |

**Totals:** claude.ai first __/30, final __/30 · ChatGPT first __/30, final __/30
