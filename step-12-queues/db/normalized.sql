-- The normalized (3NF) tables, and the three anomalies from db/anomalies.sql
-- tried again on them. Run it with: npm run db:sql -- db/normalized.sql
-- Changes happen inside BEGIN ... ROLLBACK, so the data is left as it was.

-- Rows per table, for the demo company.
SELECT 'customers' AS table_name, count(*) AS rows FROM customers WHERE org_id = 'org_demo'
UNION ALL SELECT 'categories', count(*) FROM categories WHERE org_id = 'org_demo'
UNION ALL SELECT 'products', count(*) FROM products WHERE org_id = 'org_demo'
UNION ALL SELECT 'orders', count(*) FROM orders WHERE org_id = 'org_demo'
UNION ALL SELECT 'order_items', count(*) FROM order_items WHERE org_id = 'org_demo';

-- Nothing was lost on the way: total revenue is the same in both designs.
SELECT (SELECT sum(unit_price * quantity) FROM staging.flat_sales WHERE org_id = 'org_demo') AS flat_revenue,
       (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = 'org_demo')        AS normalized_revenue;

-- One order, rebuilt by joining the tables: each fact comes from its own table.
SELECT o.order_id, o.order_date, c.name AS customer, c.city, p.name AS product,
       cat.name AS category, i.quantity, i.unit_price, p.list_price
  FROM orders o
  JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
  JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
 WHERE o.org_id = 'org_demo' AND o.order_id = 'SO-10043';

-- UPDATE: Indus Grocers has one city now, and an email change is one row.
SELECT name, email, city FROM customers WHERE org_id = 'org_demo' AND name = 'Indus Grocers';

BEGIN;

UPDATE customers SET email = 'purchasing@lahoremart.pk'
 WHERE org_id = 'org_demo' AND email = 'buying@lahoremart.pk';

ROLLBACK;

-- INSERT: a new product needs no order.
BEGIN;

INSERT INTO products (org_id, name, category_id, list_price)
SELECT 'org_demo', 'Green Tea 25 bags', category_id, 360.00
  FROM categories WHERE org_id = 'org_demo' AND name = 'Beverages';

SELECT p.name, c.name AS category, p.list_price
  FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
 WHERE p.org_id = 'org_demo' AND p.name = 'Green Tea 25 bags';

ROLLBACK;

-- DELETE: cancelling Rawal Retail's only order keeps the customer and Saffron.
BEGIN;

DELETE FROM orders WHERE org_id = 'org_demo' AND order_id = 'SO-10321';

SELECT (SELECT count(*) FROM customers WHERE org_id = 'org_demo' AND name = 'Rawal Retail') AS rawal_retail,
       (SELECT count(*) FROM products WHERE org_id = 'org_demo' AND name = 'Saffron 1g')    AS saffron,
       (SELECT count(*) FROM order_items WHERE org_id = 'org_demo' AND order_id = 'SO-10321') AS its_order_lines;

ROLLBACK;

-- THE COMPANY IN THE KEY: an order for another company can't use the demo
-- company's customer 1. (The error is expected.)
BEGIN;

SAVEPOINT cross_company;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
VALUES ('org_other', 'SO-1', 1, DATE '2026-12-01');

ROLLBACK TO SAVEPOINT cross_company;

ROLLBACK;
