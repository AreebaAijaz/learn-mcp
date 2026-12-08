-- The three anomalies of the flat spreadsheet table, staging.flat_sales.
-- Run it with: npm run db:sql -- db/anomalies.sql
-- Every change below happens inside BEGIN ... ROLLBACK, so the data is left
-- exactly as the migration made it. Read each query and predict the result
-- before you run it.

-- ===== The table at a glance ================================================
-- How many order lines, orders, customers and products, and over what dates.
SELECT count(*)                       AS order_lines,
       count(DISTINCT order_id)       AS orders,
       count(DISTINCT customer_email) AS customers,
       count(DISTINCT product_name)   AS product_cells,
       min(order_date)                AS first_order,
       max(order_date)                AS last_order
  FROM staging.flat_sales;

-- How many times each customer's name, email and city are stored.
SELECT customer_name, count(*) AS copies_of_their_details
  FROM staging.flat_sales
 GROUP BY customer_name
 ORDER BY copies_of_their_details DESC
 LIMIT 5;

-- The 1NF problem: cells holding several products and one combined price.
SELECT row_no, order_id, product_name, product_category, unit_price
  FROM staging.flat_sales
 WHERE product_name LIKE '%,%'
 ORDER BY row_no;

-- ===== 1. UPDATE ANOMALY ====================================================
-- One fact (a customer's city) is stored on every one of their rows, so it
-- can be changed on some rows and not others. It has already happened:
-- Indus Grocers moved to Karachi and only the new rows were updated.
-- Which customers have more than one city?
SELECT customer_name, customer_email,
       string_agg(DISTINCT customer_city, ' / ') AS cities,
       count(*) AS rows
  FROM staging.flat_sales
 GROUP BY customer_name, customer_email
HAVING count(DISTINCT customer_city) > 1;

-- So "Where is Indus Grocers?" has two answers, depending on which row you read.
SELECT customer_city, count(*) AS rows, min(order_date) AS from_date, max(order_date) AS to_date
  FROM staging.flat_sales
 WHERE customer_email = 'hello@indusgrocers.pk'
 GROUP BY customer_city;

-- Doing it again, live: Lahore Mart changes its email. A clerk fixes the rows
-- for this month's orders only.
BEGIN;

UPDATE staging.flat_sales
   SET customer_email = 'purchasing@lahoremart.pk'
 WHERE customer_name = 'Lahore Mart' AND order_date >= DATE '2026-12-01';

-- Lahore Mart now has two emails. Which one do we send the invoice to?
SELECT customer_email, count(*) AS rows
  FROM staging.flat_sales
 WHERE customer_name = 'Lahore Mart'
 GROUP BY customer_email;

-- Correct fix in this design: rewrite EVERY row of theirs, one change per order line.
UPDATE staging.flat_sales
   SET customer_email = 'purchasing@lahoremart.pk'
 WHERE customer_name = 'Lahore Mart';

ROLLBACK;

-- ===== 2. INSERT ANOMALY ====================================================
-- Stockroom's client adds a new product, Green Tea 25 bags, before anyone has
-- bought it. A row here is an ORDER LINE, so a product can't exist without an
-- order: order_id, order_date, the customer and the quantity are all required.
BEGIN;

SAVEPOINT before_insert;

INSERT INTO staging.flat_sales (row_no, org_id, product_name, product_category, unit_price)
VALUES (100000, 'org_demo', 'Green Tea 25 bags', 'Beverages', 360.00);

ROLLBACK TO SAVEPOINT before_insert;

-- The usual workaround: a fake order line, with made-up values.
INSERT INTO staging.flat_sales
       (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, product_category, unit_price, quantity)
VALUES (100000, 'org_demo', 'SO-NONE', DATE '2026-12-31', '(no customer)', '-', '-',
        'Green Tea 25 bags', 'Beverages', 360.00, 0);

-- Now the fake row pollutes every report: an extra order and a fake customer.
SELECT count(DISTINCT order_id)       AS orders,
       count(DISTINCT customer_email) AS customers
  FROM staging.flat_sales;

ROLLBACK;

-- ===== 3. DELETE ANOMALY ====================================================
-- Rawal Retail placed one order, which holds the only sale of Saffron 1g.
-- Their details and Saffron's price exist ONLY on those rows.
SELECT row_no, order_id, customer_name, customer_city, product_name, unit_price
  FROM staging.flat_sales
 WHERE order_id = (SELECT order_id FROM staging.flat_sales WHERE customer_name = 'Rawal Retail' LIMIT 1);

-- The customer cancels that order, so the clerk deletes its rows.
BEGIN;

DELETE FROM staging.flat_sales
 WHERE customer_name = 'Rawal Retail';

-- Rawal Retail is gone from our records, and so is the product Saffron 1g,
-- its category and its price: we lost facts that had nothing to do with the order.
SELECT (SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Rawal Retail') AS rawal_retail_rows,
       (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Saffron 1g')     AS saffron_rows,
       (SELECT count(*) FROM staging.flat_sales WHERE product_category = 'Spices')     AS spices_rows;

ROLLBACK;

-- ===== Afterwards ===========================================================
-- Proof the demo changed nothing: the counts match the first query.
SELECT count(*) AS order_lines, count(DISTINCT customer_email) AS customers
  FROM staging.flat_sales;
