-- 0003_second_normal_form
--
-- RULE (2NF): be in 1NF, and in a table with a COMPOSITE key, every other
-- column must depend on the WHOLE key, not on part of it.
--
-- WHAT BREAKS IT in staging.sales_1nf, key (org_id, order_id, product_name):
--   * order_date, customer_name, customer_email, customer_city depend on the
--     order alone (org_id, order_id): every line of an order repeats them.
--   * product_category depends on the product alone (org_id, product_name):
--     every sale of Sugar 1kg repeats "Grocery".
--   * unit_price and quantity depend on the WHOLE key: how many of THIS product
--     on THIS order, and the price it sold for on THIS order. They stay.
--
-- THE FIX: one table per thing the key's parts identify: orders, products,
-- and the order lines that join them.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.products_2nf (
  org_id           text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  -- The catalog price NOW. The price on an old order line is a different
  -- fact (what it sold for then), which is why order lines keep their own.
  list_price       numeric(10,2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_id     text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id)     REFERENCES staging.orders_2nf   (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- One row per order. If two lines of one order disagreed about its date or
-- customer, DISTINCT would keep both and the primary key would reject the
-- second: the key PROVES these columns depend on the order alone.
INSERT INTO staging.orders_2nf (org_id, order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf;

-- One row per product, with its category and its latest selling price.
INSERT INTO staging.products_2nf (org_id, product_name, product_category, list_price)
SELECT DISTINCT ON (org_id, product_name)
       org_id, product_name, product_category, unit_price
  FROM staging.sales_1nf
 ORDER BY org_id, product_name, order_date DESC, order_id DESC;

INSERT INTO staging.order_lines_2nf (org_id, order_id, product_name, unit_price, quantity)
SELECT org_id, order_id, product_name, unit_price, quantity
  FROM staging.sales_1nf;

DO $$
BEGIN
  IF (SELECT sum(unit_price * quantity) FROM staging.sales_1nf)
     <> (SELECT sum(unit_price * quantity) FROM staging.order_lines_2nf) THEN
    RAISE EXCEPTION 'Total revenue changed while splitting out orders and products.';
  END IF;
END $$;
