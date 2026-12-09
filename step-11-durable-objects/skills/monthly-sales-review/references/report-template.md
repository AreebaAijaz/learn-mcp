# Monthly sales review: report layout

Keep the whole review under about 300 words. Use these headings, in this order.

## <Month YYYY> at a glance

Two or three sentences: total revenue and orders for the month (from
`get_sales_summary`), and how that compares with the month before. If the
company playbook has a monthly target, say whether the month met it, quoting
both numbers.

## What drove it

- The top products and top customers for the month, with their revenue.
- "Everything else" from `other_revenue`.
- Any large orders (at or above the company's threshold) from `list_orders`.

## Recommendations

Two or three specific, practical next steps grounded in the numbers above, for
example a customer whose orders fell, a product to restock, or a slow week to
look into. Say which number each recommendation rests on.

## Sign-off

If the company playbook lists sign-off steps, list them here as a checklist,
quoted as written. If there is no playbook, write "No company sign-off steps
are set; ask a company admin to add them with update_company_playbook."
