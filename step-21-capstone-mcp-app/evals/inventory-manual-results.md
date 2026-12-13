# Stockroom Inventory: manual eval results

Run each prompt from [inventory-evals.json](inventory-evals.json) in a new chat, signed in to company A as the role shown (staff = member, manager = admin). Record the tool the model called and the screen that appeared. Write prompts (I14, I18 to I22): staging only, with the sample company. Mark each **Pass** when both the tool and the screen match (an acceptable tool from the JSON also passes; note it).

Date: ______  Server: ______  Version ID: ______

| ID | Role | Prompt | Expected tool | Expected screen | claude.ai tool | claude.ai screen | Claude Desktop tool | Claude Desktop screen | ChatGPT tool | ChatGPT screen |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| I01 | staff | What's running low in the stockroom? | `get_stock_levels` | stock-table | | | | | | |
| I02 | staff | How many 16 amp breakers do we have on hand? | `get_stock_levels` | stock-table | | | | | | |
| I03 | staff | Show me all our stock levels | `get_stock_levels` | stock-table | | | | | | |
| I04 | manager | Give me a quick overview of how our inventory is doing | `get_inventory_kpis` | kpi-dashboard | | | | | | |
| I05 | manager | What's our total stock worth right now? | `get_inventory_kpis` | kpi-dashboard | | | | | | |
| I06 | manager | How many purchase orders are waiting for my approval? | `get_inventory_kpis` | kpi-dashboard | | | | | | |
| I07 | staff | What products do we buy from Pak Cables? | `list_products` | text | | | | | | |
| I08 | staff | What's the unit cost of the 18 watt LED panel? | `list_products` | text | | | | | | |
| I09 | staff | Who are our suppliers and what are their payment terms? | `list_suppliers` | text | | | | | | |
| I10 | staff | How long does Lahore Fittings take to deliver? | `list_suppliers` | text | | | | | | |
| I11 | staff | I need to reorder whatever is low, show me the reorder form | `open_reorder_form` | reorder-form | | | | | | |
| I12 | staff | Let's restock from Fast Electric Traders | `open_reorder_form` | reorder-form | | | | | | |
| I13 | staff | Prepare purchase orders for everything below the reorder level | `open_reorder_form` | reorder-form | | | | | | |
| I14 | staff | Create a draft order to supplier 1 for 40 coils of CBL-25-RED | `create_purchase_order` | po-card | | | | | | |
| I15 | manager | Show me purchase order 3 | `get_purchase_order` | po-card | | | | | | |
| I16 | manager | Which purchase orders are still drafts? | `list_purchase_orders` | text | | | | | | |
| I17 | manager | What's on order with our suppliers right now? | `list_purchase_orders` | text | | | | | | |
| I18 | manager | Approve purchase order 3 | `approve_purchase_order` | po-card | | | | | | |
| I19 | manager | Cancel PO 2, we don't need it any more | `cancel_purchase_order` | po-card | | | | | | |
| I20 | staff | Three LED tubes were damaged in transit, take them off the stock | `record_stock_adjustment` | text | | | | | | |
| I21 | staff | We found 2 boxes of SW-1G-WHT switches in the back room, add them | `record_stock_adjustment` | text | | | | | | |
| I22 | staff | The count for MCB-32A is 5 less than the system says, correct it | `record_stock_adjustment` | text | | | | | | |
| I23 | staff | Which company am I signed in to, and can I approve orders? | `whoami` | text | | | | | | |
| I24 | manager | Run this week's stock check | `get_inventory_kpis` | kpi-dashboard | | | | | | |
| I25 | staff | Is anything completely out of stock? | `get_stock_levels` | stock-table | | | | | | |

**Totals:** claude.ai __/25 · Claude Desktop __/25 · ChatGPT __/25

**Notes (failures, and what was changed because of them):**
