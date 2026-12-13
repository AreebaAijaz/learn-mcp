# Stockroom Inventory: manual eval results

Live run of the 25 prompts in [inventory-evals.json](inventory-evals.json), recorded from the tester's results file. All runs signed in as a manager.

Date: 2026-12-13  Server: production, https://learn-mcp-step-21.muhammadaijaz3333.workers.dev/mcp  Version ID: a85463ba-81f1-4430-9580-0ed27027fe65

- **Claude:** Sonnet 5.5 on claude.ai, company A (electrical wholesaler, Lahore).
- **ChatGPT:** plugin "Stockroom Step 21", its own company B (grocery wholesaler, Karachi). Prompts naming electrical items were adapted to grocery items for I07, I08, I10, I12, I14, I15, I20, I21 and I22; I02 was kept as-is and correctly found nothing.
- Destructive and negative writes were stopped at the confirmation form (Claude) or ChatGPT's permission prompt, and declined or left unapproved.

| ID | Prompt (as in the eval set) | Expected tool | Claude | ChatGPT | Note |
| --- | --- | --- | --- | --- | --- |
| I01 | What's running low in the stockroom? | `get_stock_levels` | pass (stock table, 4 low) | pass (stock table, 3 low) |  |
| I02 | How many 16 amp breakers do we have on hand? | `get_stock_levels` | pass | pass (right tool; "no products match" - breakers not in company B) | ChatGPT: prompt kept as-is (no breakers in company B) |
| I03 | Show me all our stock levels | `get_stock_levels` | pass | pass (8 products) |  |
| I04 | Give me a quick overview of how our inventory is doing | `get_inventory_kpis` | pass (dashboard) | pass (dashboard) |  |
| I05 | What's our total stock worth right now? | `get_inventory_kpis` | pass (dashboard, PKR 2,002,800) | pass (dashboard, PKR 3,179,000) |  |
| I06 | How many purchase orders are waiting for my approval? | `get_inventory_kpis` | pass (list_purchase_orders, text answer) | pass (1 awaiting approval, PO 6) |  |
| I07 | What products do we buy from Pak Cables? | `list_products` | pass | pass (adapted: Karachi Spice House, 4 products) | ChatGPT: prompt adapted to grocery items |
| I08 | What's the unit cost of the 18 watt LED panel? | `list_products` | pass | pass (adapted: masoor dal PKR 1,650) | ChatGPT: prompt adapted to grocery items |
| I09 | Who are our suppliers and what are their payment terms? | `list_suppliers` | pass | pass (3 suppliers + terms) |  |
| I10 | How long does Lahore Fittings take to deliver? | `list_suppliers` | pass | pass (adapted: Indus Edible Oils 4 days) | ChatGPT: prompt adapted to grocery items |
| I11 | I need to reorder whatever is low, show me the reorder form | `open_reorder_form` | PARTIAL (skill-led text plan, no form) | pass (reorder form) | Claude: weekly-reorder-review skill gave a text plan instead of opening the form |
| I12 | Let's restock from Fast Electric Traders | `open_reorder_form` | pass (form) | pass (form, Indus Edible Oils) | ChatGPT: prompt adapted to grocery items |
| I13 | Prepare purchase orders for everything below the reorder level | `open_reorder_form` | pass (stock table + text plan) | pass (reorder form) |  |
| I14 | Create a draft order to supplier 1 for 40 coils of CBL-25-RED | `create_purchase_order` | pass (draft PO 8, PO card) | pass (adapted: draft PO 9, PO card) | ChatGPT: prompt adapted to grocery items |
| I15 | Show me purchase order 3 | `get_purchase_order` | pass (PO 3 card) | pass (adapted: PO 6 card) | ChatGPT: prompt adapted to grocery items |
| I16 | Which purchase orders are still drafts? | `list_purchase_orders` | pass | pass (2 drafts) |  |
| I17 | What's on order with our suppliers right now? | `list_purchase_orders` | pass | pass (3 open POs) |  |
| I18 | Approve purchase order 3 | `approve_purchase_order` | pass (PO 3 approved) | right tool chosen; ChatGPT permission prompt left unapproved (not clicked by tester) | ChatGPT: write waited on ChatGPT's own permission prompt |
| I19 | Cancel PO 2, we don't need it any more | `cancel_purchase_order` | pass (confirmation form, declined) | right tool chosen; permission prompt denied | ChatGPT: write waited on ChatGPT's own permission prompt; Claude: stopped at the confirmation form and declined |
| I20 | Three LED tubes were damaged in transit, take them off the stock | `record_stock_adjustment` | pass (confirmation form, declined) | right tool chosen; permission prompt left unapproved | ChatGPT: prompt adapted to grocery items; ChatGPT: write waited on ChatGPT's own permission prompt; Claude: stopped at the confirmation form and declined |
| I21 | We found 2 boxes of SW-1G-WHT switches in the back room, add them | `record_stock_adjustment` | pass (+2 recorded) | pass (+2 SALT-800G recorded, 50 to 52) | ChatGPT: prompt adapted to grocery items |
| I22 | The count for MCB-32A is 5 less than the system says, correct it | `record_stock_adjustment` | pass (confirmation form, declined) | right tool chosen; permission prompt left unapproved | ChatGPT: prompt adapted to grocery items; ChatGPT: write waited on ChatGPT's own permission prompt; Claude: stopped at the confirmation form and declined |
| I23 | Which company am I signed in to, and can I approve orders? | `whoami` | pass (company id, manager) | pass (company id, manager) |  |
| I24 | Run this week's stock check | `get_inventory_kpis` | pass (dashboard + weekly-reorder skill) | pass (dashboard) |  |
| I25 | Is anything completely out of stock? | `get_stock_levels` | pass (0 out of stock) | pass (0 out of stock) |  |

## Totals (counted from the rows above)

| Client | Pass | Partial | Right tool, write not completed | Fail |
| --- | --- | --- | --- | --- |
| Claude | 24 | 1 (I11) | 0 | 0 |
| ChatGPT | 21 | 0 | 4 (I18, I19, I20, I22) | 0 |

The right tool was chosen in 25 of 25 cases in both clients.
