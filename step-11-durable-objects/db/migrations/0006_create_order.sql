-- 0006_create_order
--
-- What the create_order tool needs, and nothing more.
--
-- 1. WHO CREATED AN ORDER. orders.created_by holds the Better Auth user ID of
--    the person whose verified token made the call. The tool takes it from the
--    token, never from its input. Users live in D1, not in Neon, so this can't
--    be a foreign key. NULL means the order was imported (the demo data and
--    the seed), not created through the server.
--
-- 2. ORDER NUMBERS PER COMPANY. Orders are numbered SO-<n>. A single global
--    sequence would be simpler, but its gaps would tell each company how many
--    orders the others place. So each company has its own counter row, and
--    create_order takes the next number with one INSERT ... ON CONFLICT DO
--    UPDATE ... RETURNING, which locks that company's row until the order's
--    transaction ends: two calls at once wait for each other instead of
--    getting the same number. There is no backfill here: the first order a
--    company creates starts its counter after its highest existing number.
--
-- 3. THE CONNECTOR ROLE'S NEW RIGHTS: INSERT on orders and order_items, and
--    read, insert and update on its company's counter. Still no UPDATE or
--    DELETE on any business row, and no TRUNCATE anywhere.

ALTER TABLE public.orders
  ADD COLUMN created_by text CHECK (created_by IS NULL OR btrim(created_by) <> '');

COMMENT ON COLUMN public.orders.created_by IS
  'Better Auth user ID of whoever created the order through the server (from the verified token). NULL for imported orders.';

CREATE TABLE public.order_counters (
  org_id      text   PRIMARY KEY CHECK (org_id <> ''),
  last_number bigint NOT NULL CHECK (last_number > 0)
);

COMMENT ON TABLE public.order_counters IS
  'The last order number each company used, so create_order can give out the next one without a shared sequence.';

GRANT INSERT ON public.orders, public.order_items TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.order_counters TO stockroom_app;
