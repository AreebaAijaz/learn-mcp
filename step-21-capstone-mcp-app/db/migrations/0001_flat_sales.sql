-- 0001_flat_sales: the demo company's sales history, exactly as it arrived:
-- one big spreadsheet. This table is deliberately badly designed. Later
-- migrations normalize it (1NF, 2NF, 3NF) into proper tables; this one stays
-- in the `staging` schema so we can compare the two designs.
--
-- What is wrong with it, on purpose:
--   * One row per ORDER LINE, but every row repeats the customer's name, email
--     and city and the product's name, category and price. The same fact is
--     stored hundreds of times, so it can be changed in one place and not the
--     others (an update anomaly).
--   * A few rows put several products in one cell ("Basmati Rice 5kg, Cooking
--     Oil 3L"), with one combined price. A cell should hold one value (1NF).
--   * You can't record a customer or a product until they appear on an order
--     (an insert anomaly), and deleting an order can delete the only record of
--     a customer or a product (a delete anomaly).
--
-- Every row belongs to one company (org_id), the tenant from step 4. This is
-- the fixed demo company; a seed script copies its data into your company.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_no           integer PRIMARY KEY,   -- the spreadsheet's row number
  org_id           text          NOT NULL,
  order_id         text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL, -- Pakistani rupees (PKR)
  quantity         integer       NOT NULL
);

COMMENT ON TABLE staging.flat_sales IS
  'The demo company''s 2026 sales as imported from a spreadsheet: one row per order line, unnormalized on purpose.';

-- A year of sales (2026), built from fixed rules rather than random(), so every
-- database that runs this migration gets exactly the same rows.
INSERT INTO staging.flat_sales (
  row_no, org_id, order_id, order_date,
  customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
)
WITH customers (id, name, email, city) AS (
  VALUES
    ( 1, 'Karachi Foods',       'orders@karachifoods.pk',     'Karachi'),
    ( 2, 'Lahore Mart',         'buying@lahoremart.pk',       'Lahore'),
    ( 3, 'Indus Grocers',       'hello@indusgrocers.pk',      'Hyderabad'),
    ( 4, 'Margalla Superstore', 'purchase@margallastore.pk',  'Islamabad'),
    ( 5, 'Peshawar Bazaar Co',  'accounts@peshawarbazaar.pk', 'Peshawar'),
    ( 6, 'Faisal Traders',      'faisal@faisaltraders.pk',    'Faisalabad'),
    ( 7, 'Quetta Fresh',        'team@quettafresh.pk',        'Quetta'),
    ( 8, 'Multan Corner Shop',  'owner@multancorner.pk',      'Multan'),
    ( 9, 'Sialkot Wholesale',   'sales@sialkotwholesale.pk',  'Sialkot'),
    (10, 'Clifton Deli',        'manager@cliftondeli.pk',     'Karachi'),
    (11, 'Gulberg Grocers',     'info@gulberggrocers.pk',     'Lahore'),
    (12, 'Rawal Retail',        'orders@rawalretail.pk',      'Rawalpindi')  -- one order only
),
products (id, name, category, price) AS (
  VALUES
    ( 1, 'Basmati Rice 5kg',        'Grocery',   2450.00),
    ( 2, 'Cooking Oil 3L',          'Grocery',   1890.00),  -- 2090.00 from 1 July
    ( 3, 'Sugar 1kg',               'Grocery',    165.00),
    ( 4, 'Red Lentils 1kg',         'Grocery',    380.00),
    ( 5, 'Black Tea 950g',          'Beverages', 1650.00),
    ( 6, 'Mango Juice 1L',          'Beverages',  320.00),
    ( 7, 'Mineral Water 1.5L x6',   'Beverages',  540.00),
    ( 8, 'Full Cream Milk 1L',      'Dairy',      290.00),
    ( 9, 'Plain Yogurt 500g',       'Dairy',      180.00),
    (10, 'Potato Chips 150g',       'Snacks',     150.00),
    (11, 'Chocolate Biscuits 12pk', 'Snacks',     420.00),
    (12, 'Laundry Detergent 2kg',   'Household', 1150.00),
    (13, 'Dishwashing Liquid 1L',   'Household',  450.00),
    (14, 'Saffron 1g',              'Spices',    1200.00)   -- sold once only
),
-- 360 everyday orders spread over the year, each from one of customers 1-11,
-- with 1 to 4 different products from products 1-13.
generated_orders AS (
  SELECT o                                       AS order_key,
         DATE '2026-01-01' + ((o - 1) * 365 / 360) AS order_date,
         1 + (o * 7) % 11                        AS customer_id,
         1 + (o * 5) % 4                         AS line_count
    FROM generate_series(1, 360) AS o
),
generated_lines AS (
  SELECT g.order_key, g.order_date, g.customer_id, l AS line_no,
         p.name     AS product_name,
         p.category AS product_category,
         -- The supplier raised the oil price mid-year. Old order lines keep the
         -- price they were sold at, so one product shows two prices.
         CASE WHEN p.id = 2 AND g.order_date >= DATE '2026-07-01' THEN 2090.00 ELSE p.price END AS unit_price,
         1 + (g.order_key * l * 11) % 12 AS quantity
    FROM generated_orders g
   CROSS JOIN LATERAL generate_series(1, g.line_count) AS l
    -- 5 and 13 share no factor, so the products within one order differ.
    JOIN products p ON p.id = 1 + (g.order_key * 3 + l * 5) % 13
),
-- Rows typed by hand, each showing a problem on purpose.
planted_lines (order_key, order_date, customer_id, line_no, product_name, product_category, unit_price, quantity) AS (
  VALUES
    -- Several products in one cell, with their prices added together (breaks 1NF).
    (1001, DATE '2026-02-11',  1, 1, 'Basmati Rice 5kg, Cooking Oil 3L',                          'Grocery, Grocery',          4340.00,  2),
    (1002, DATE '2026-03-27',  4, 1, 'Black Tea 950g, Sugar 1kg',                                 'Beverages, Grocery',        1815.00,  4),
    (1003, DATE '2026-05-08',  2, 1, 'Potato Chips 150g, Chocolate Biscuits 12pk, Mango Juice 1L', 'Snacks, Snacks, Beverages',  890.00,  6),
    (1004, DATE '2026-06-19',  9, 1, 'Laundry Detergent 2kg, Dishwashing Liquid 1L',              'Household, Household',      1600.00,  3),
    (1005, DATE '2026-08-30',  6, 1, 'Full Cream Milk 1L, Plain Yogurt 500g',                     'Dairy, Dairy',               470.00, 12),
    (1006, DATE '2026-10-22', 10, 1, 'Mineral Water 1.5L x6, Mango Juice 1L',                     'Beverages, Beverages',       860.00,  5),
    -- Rawal Retail's only order, and the only sale of Saffron ever.
    (1007, DATE '2026-11-14', 12, 1, 'Sugar 1kg',  'Grocery', 165.00, 10),
    (1007, DATE '2026-11-14', 12, 2, 'Saffron 1g', 'Spices', 1200.00,  3)
),
all_lines AS (
  SELECT * FROM generated_lines
  UNION ALL
  SELECT * FROM planted_lines
),
-- Number the orders in date order, so order IDs rise with the date.
numbered AS (
  SELECT a.*, dense_rank() OVER (ORDER BY a.order_date, a.order_key) AS order_seq
    FROM all_lines a
)
SELECT row_number() OVER (ORDER BY n.order_seq, n.line_no),
       'org_demo',
       'SO-' || (10000 + n.order_seq),
       n.order_date,
       c.name,
       c.email,
       -- Indus Grocers moved to Karachi in September. Whoever kept the sheet
       -- typed the new city on new rows only, so the old rows still say
       -- Hyderabad: one customer, two cities (an update anomaly, already made).
       CASE WHEN c.id = 3 AND n.order_date >= DATE '2026-09-01' THEN 'Karachi' ELSE c.city END,
       n.product_name,
       n.product_category,
       n.unit_price,
       n.quantity
  FROM numbered n
  JOIN customers c ON c.id = n.customer_id;
