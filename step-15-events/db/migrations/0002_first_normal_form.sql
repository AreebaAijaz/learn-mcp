-- 0002_first_normal_form
--
-- RULE (1NF): every cell holds ONE value, there are no repeating groups, and
-- every row can be told apart by a key.
--
-- WHAT BREAKS IT in staging.flat_sales:
--   * product_name, product_category and unit_price: six rows hold a LIST in
--     one cell ("Basmati Rice 5kg, Cooking Oil 3L", "Grocery, Grocery") and a
--     combined price (4340.00) that belongs to no single product.
--   * The key: row_no is only the spreadsheet's row number, and it doesn't
--     include the company, so two companies' sheets would collide on row 1.
--
-- THE FIX: one row per product per order, with the price that product really
-- sold for, keyed by (org_id, order_id, product_name).

-- The flat table keeps its rows (compare_designs reads it), but its key now
-- includes the company, so each company can have its own row 1. 0001 can't be
-- edited because it has already run, so the change is a new migration.
ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_no);

CREATE TABLE staging.sales_1nf (
  org_id           text          NOT NULL,
  order_id         text          NOT NULL,
  product_name     text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL,
  quantity         integer       NOT NULL,
  -- No product appears twice in one order, so order + product picks one row.
  PRIMARY KEY (org_id, order_id, product_name)
);

INSERT INTO staging.sales_1nf (
  org_id, order_id, product_name, order_date,
  customer_name, customer_email, customer_city,
  product_category, unit_price, quantity
)
-- Rows that already hold one product move across as they are.
SELECT org_id, order_id, product_name, order_date,
       customer_name, customer_email, customer_city,
       product_category, unit_price, quantity
  FROM staging.flat_sales
 WHERE product_name NOT LIKE '%,%'
UNION ALL
-- A list cell becomes one row per product. unnest() walks the product list and
-- the category list side by side, so the Nth product gets the Nth category.
SELECT f.org_id, f.order_id, item.product_name, f.order_date,
       f.customer_name, f.customer_email, f.customer_city,
       item.product_category, price.unit_price, f.quantity
  FROM staging.flat_sales f
 CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ', '),
                           string_to_array(f.product_category, ', ')) AS item (product_name, product_category)
 -- The combined price can't be split by arithmetic, so each product takes the
 -- price it sold for on its own nearest in time (the oil price changed in July).
 CROSS JOIN LATERAL (
   SELECT s.unit_price
     FROM staging.flat_sales s
    WHERE s.org_id = f.org_id
      AND s.product_name = item.product_name
    ORDER BY abs(s.order_date - f.order_date), s.row_no
    LIMIT 1
 ) AS price
 WHERE f.product_name LIKE '%,%';

-- Check before committing: the split prices must add up to each combined
-- price, and no revenue may appear or vanish. If not, the whole migration is
-- rolled back and nothing changes.
DO $$
DECLARE
  bad_orders text;
BEGIN
  SELECT string_agg(f.order_id, ', ') INTO bad_orders
    FROM staging.flat_sales f
   WHERE f.product_name LIKE '%,%'
     AND f.unit_price <> (SELECT sum(s.unit_price) FROM staging.sales_1nf s
                           WHERE s.org_id = f.org_id AND s.order_id = f.order_id);
  IF bad_orders IS NOT NULL THEN
    RAISE EXCEPTION 'Split prices do not add up to the combined price for: %', bad_orders;
  END IF;

  IF (SELECT sum(unit_price * quantity) FROM staging.flat_sales)
     <> (SELECT sum(unit_price * quantity) FROM staging.sales_1nf) THEN
    RAISE EXCEPTION 'Total revenue changed while splitting list cells.';
  END IF;
END $$;
