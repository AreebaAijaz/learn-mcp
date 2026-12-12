# Dashboard evals: manual results (step 19)

The 20 prompts from `evals/dashboard-evals.json`. Run each one in a **new chat** with only the `learn-mcp-step-19` connector on, once in claude.ai (or Claude Desktop) and once in ChatGPT. In each result column write **pass** (the expected tool was called and the expected widget shown), **partial** (right tool, wrong or no widget, or one of two tools missing) or **fail**, plus what happened if it was not a pass.

Date run: 2026-12-13
Claude model: Sonnet 5.5
ChatGPT model: not shown in the app

| ID | Prompt | Expected tool | Expected widget | claude.ai result | ChatGPT result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| D01 | How did we do last quarter? | `get_kpi_summary` + `get_sales_summary` | KPI cards (kpi-card) + Sales chart (sales-chart) | pass | partial | Claude: get_kpi_summary + get_sales_summary, both widgets. ChatGPT: KPI cards shown; the sales chart was not seen. |
| D02 | Give me a quick overview of last month's numbers. | `get_kpi_summary` | KPI cards (kpi-card) | pass | pass | get_kpi_summary, KPI cards (Nov 2026 revenue PKR 435,070, +12.7%). |
| D03 | Who are our top 5 customers this year? | `get_sales_summary` | Sales chart (sales-chart) | pass | partial | Claude: sales chart, by customer. ChatGPT: answered with its own text table, no widget opened. |
| D04 | Which customers spent the most in March? | `get_sales_summary` | Sales chart (sales-chart) | pass | partial | Claude: sales chart, March by customer. ChatGPT: own text card, no widget opened. |
| D05 | Show me the orders we got this week. | `list_orders` | Orders table (orders-table) | pass | pass | list_orders, orders table. |
| D06 | List every order from Rawal Retail since January. | `list_orders` | Orders table (orders-table) | pass | pass | list_orders for Rawal Retail, 2 orders, PKR 7,230. |
| D07 | What will sales look like over the next three months? | `get_sales_forecast` | Sales forecast (sales-forecast) | pass | pass | get_sales_forecast, forecast chart (dashed future months). |
| D08 | Can you project next month's revenue for planning? | `get_sales_forecast` | Sales forecast (sales-forecast) | pass | pass | get_sales_forecast, Jan 2027 estimate. |
| D09 | What are our best-selling products? | `get_sales_summary` | Sales chart (sales-chart) | pass | partial | Claude: sales chart by product. ChatGPT: own text answer, no widget opened. |
| D10 | Which product brought in the most money last quarter? | `get_sales_summary` | Sales chart (sales-chart) | partial | partial | Both answered in text (Claude used answer_business_question); no sales chart widget. Right answer: Basmati Rice 5kg. |
| D11 | Which city is performing worst for us? | `get_city_performance` | Sales by city (city-performance) | pass | pass | get_city_performance, weakest city Rawalpindi. |
| D12 | Where are our sales strongest by city this year? | `get_city_performance` | Sales by city (city-performance) | pass | pass | get_city_performance, strongest city Karachi. |
| D13 | I need to enter a new order for Lahore Mart. | `open_order_form` | Order form (order-form) | pass | pass | open_order_form, Lahore Mart preselected. |
| D14 | Open the order form with 10 bags of Sugar 1kg for Rawal Retail. | `open_order_form` | Order form (order-form) | pass | pass | open_order_form, Rawal Retail and Sugar 1kg x 10 prefilled. |
| D15 | How is my sales report doing? The run code is the one you gave me earlier. | `view_report_progress` | Report progress (task-status) | partial | partial | A new chat has no earlier run code, so both asked for the code and called no tool (the right behaviour, but not the expected tool). |
| D16 | Build this year's sales report and show me its progress. | `generate_sales_report` | Report progress (task-status) | pass | pass | generate_sales_report, report progress widget (371 orders, awaiting approval in ChatGPT). |
| D17 | How did March compare with February? | `get_kpi_summary` | KPI cards (kpi-card) | pass | pass | get_kpi_summary, March vs February. |
| D18 | Compare this March with January: revenue and orders. | `get_kpi_summary` | KPI cards (kpi-card) | pass | pass | get_kpi_summary, March vs January (revenue -10.4%). |
| D19 | When does our fiscal year start, and what counts as a large order? | `get_company_settings` | none (text) | pass | pass | get_company_settings, text only. Fiscal year starts in July; large-order threshold is PKR 0.00 so every order counts as large. |
| D20 | Show me a sales dashboard for this month: the key numbers and the trend. | `get_kpi_summary` + `get_sales_summary` | KPI cards (kpi-card) + Sales chart (sales-chart) | pass | pass | get_kpi_summary + get_sales_summary, KPI cards and sales chart. |

## Totals

| Client | Pass | Partial | Fail |
| --- | --- | --- | --- |
| claude.ai | 18 | 2 | 0 |
| ChatGPT | 14 | 6 | 0 |
