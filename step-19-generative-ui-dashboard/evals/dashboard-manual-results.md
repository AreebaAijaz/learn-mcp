# Dashboard evals: manual results (step 19)

The 20 prompts from `evals/dashboard-evals.json`. Run each one in a **new chat** with only the `learn-mcp-step-19` connector on, once in claude.ai (or Claude Desktop) and once in ChatGPT. In each result column write **pass** (the expected tool was called and the expected widget shown), **partial** (right tool, wrong or no widget, or one of two tools missing) or **fail**, plus what happened if it was not a pass.

Date run: 
Claude model: 
ChatGPT model: 

| ID | Prompt | Expected tool | Expected widget | claude.ai result | ChatGPT result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| D01 | How did we do last quarter? | `get_kpi_summary` + `get_sales_summary` | KPI cards (kpi-card) + Sales chart (sales-chart) |  |  |  |
| D02 | Give me a quick overview of last month's numbers. | `get_kpi_summary` | KPI cards (kpi-card) |  |  |  |
| D03 | Who are our top 5 customers this year? | `get_sales_summary` | Sales chart (sales-chart) |  |  |  |
| D04 | Which customers spent the most in March? | `get_sales_summary` | Sales chart (sales-chart) |  |  |  |
| D05 | Show me the orders we got this week. | `list_orders` | Orders table (orders-table) |  |  |  |
| D06 | List every order from Rawal Retail since January. | `list_orders` | Orders table (orders-table) |  |  |  |
| D07 | What will sales look like over the next three months? | `get_sales_forecast` | Sales forecast (sales-forecast) |  |  |  |
| D08 | Can you project next month's revenue for planning? | `get_sales_forecast` | Sales forecast (sales-forecast) |  |  |  |
| D09 | What are our best-selling products? | `get_sales_summary` | Sales chart (sales-chart) |  |  |  |
| D10 | Which product brought in the most money last quarter? | `get_sales_summary` | Sales chart (sales-chart) |  |  |  |
| D11 | Which city is performing worst for us? | `get_city_performance` | Sales by city (city-performance) |  |  |  |
| D12 | Where are our sales strongest by city this year? | `get_city_performance` | Sales by city (city-performance) |  |  |  |
| D13 | I need to enter a new order for Lahore Mart. | `open_order_form` | Order form (order-form) |  |  |  |
| D14 | Open the order form with 10 bags of Sugar 1kg for Rawal Retail. | `open_order_form` | Order form (order-form) |  |  |  |
| D15 | How is my sales report doing? The run code is the one you gave me earlier. | `view_report_progress` | Report progress (task-status) |  |  |  |
| D16 | Build this year's sales report and show me its progress. | `generate_sales_report` | Report progress (task-status) |  |  |  |
| D17 | How did March compare with February? | `get_kpi_summary` | KPI cards (kpi-card) |  |  |  |
| D18 | Compare this March with January: revenue and orders. | `get_kpi_summary` | KPI cards (kpi-card) |  |  |  |
| D19 | When does our fiscal year start, and what counts as a large order? | `get_company_settings` | none (text) |  |  |  |
| D20 | Show me a sales dashboard for this month: the key numbers and the trend. | `get_kpi_summary` + `get_sales_summary` | KPI cards (kpi-card) + Sales chart (sales-chart) |  |  |  |

## Totals

| Client | Pass | Partial | Fail |
| --- | --- | --- | --- |
| claude.ai |  |  |  |
| ChatGPT |  |  |  |
