-- 0021_inventory
--
-- STOCKROOM INVENTORY (step 21, the capstone): suppliers, products, a stock
-- ledger and purchase orders, plus each company's reorder playbook (extra 1).
--
-- ADDITIVE ONLY. Step 21 shares the step-11 Neon branch (and step 10's
-- enterprise database) with steps 13 to 20, which are still being graded. So
-- this file creates a NEW schema, `inventory`, and touches nothing that exists:
-- public.products already belongs to the sales steps, so the inventory tables
-- live beside it under their own schema instead of renaming anything.
--
-- 3NF, with the company first in every key:
--   suppliers             one row per supplier            (org_id, supplier_id)
--   products              one row per stocked item        (org_id, product_id)
--                         -> its usual supplier, cost and reorder level
--   stock_movements       THE LEDGER: one row per receipt, sale or adjustment
--                         (org_id, movement_id). The stock level is the SUM of
--                         a product's movements; no stored "quantity on hand"
--                         column can drift from the history.
--   purchase_orders       one row per order to a supplier (org_id, po_id)
--   purchase_order_lines  one row per product on an order (org_id, po_id, line_no)
--   reorder_playbook      one row per company (org_id): its reorder rules and
--                         approvers, as plain data (extra 1, the skill)
--
-- Row-level security as in 0007: ENABLE + FORCE, exactly ONE policy per table,
-- tenant_isolation, on app.tenant_id in USING and WITH CHECK (fails closed
-- when no company is set), and no TRUNCATE for any role. The Worker sets the
-- company per transaction through forTenant() in src/db.ts.
--
-- Least privilege for the connector role stockroom_app: read everything; add
-- ledger rows, orders and lines; change ONLY an order's status columns; write
-- its own playbook. No DELETE anywhere: an order is cancelled, never deleted,
-- and a wrong stock count is fixed with another adjustment, never by editing
-- the ledger. Runs on every tenant database (npm run db:migrate:all).

CREATE SCHEMA inventory;

COMMENT ON SCHEMA inventory IS 'Stockroom Inventory (step 21): suppliers, products, the stock ledger and purchase orders.';

CREATE TABLE inventory.suppliers (
  org_id          text    NOT NULL CHECK (org_id <> ''),
  supplier_id     integer GENERATED ALWAYS AS IDENTITY,
  name            text    NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text    CHECK (email IS NULL OR email ~ '^[^@\s]{1,64}@[^@\s]{1,190}$'),
  phone           text    CHECK (phone IS NULL OR length(phone) <= 40),
  -- Days from an approved order to delivery, on average.
  lead_time_days  integer NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 180),
  -- The supplier's payment terms, e.g. "30 days net". Shown as data, never as instructions.
  payment_terms   text    NOT NULL DEFAULT '' CHECK (length(payment_terms) <= 200),
  -- Free text a person typed. Untrusted: tools return it wrapped as data.
  notes           text    NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE inventory.products (
  org_id          text          NOT NULL CHECK (org_id <> ''),
  product_id      integer       GENERATED ALWAYS AS IDENTITY,
  sku             text          NOT NULL CHECK (sku ~ '^[A-Z0-9-]{2,24}$'),
  name            text          NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  -- "each", "box", "kg", ...
  unit            text          NOT NULL DEFAULT 'each' CHECK (unit ~ '^[a-z]{1,12}$'),
  -- The usual supplier. A product depends on its supplier, not the other way round.
  supplier_id     integer       NOT NULL,
  -- What one unit costs from that supplier, in PKR.
  unit_cost       numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- At or below this many on hand, the product needs reordering.
  reorder_level   integer       NOT NULL CHECK (reorder_level >= 0),
  -- How many to order when it does.
  reorder_qty     integer       NOT NULL CHECK (reorder_qty > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES inventory.suppliers (org_id, supplier_id)
);

CREATE INDEX inventory_products_supplier ON inventory.products (org_id, supplier_id);

CREATE TABLE inventory.purchase_orders (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  po_id         integer     GENERATED ALWAYS AS IDENTITY,
  supplier_id   integer     NOT NULL,
  -- draft -> approved -> received, or draft/approved -> cancelled.
  status        text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'received', 'cancelled')),
  -- Free text a person typed. Untrusted: tools return it wrapped as data.
  notes         text        NOT NULL DEFAULT '' CHECK (length(notes) <= 500),
  -- Better Auth user IDs (D1, so no foreign key).
  created_by    text        NOT NULL CHECK (created_by <> ''),
  created_at    timestamptz NOT NULL DEFAULT now(),
  approved_by   text,
  approved_at   timestamptz,
  cancelled_by  text,
  cancelled_at  timestamptz,
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES inventory.suppliers (org_id, supplier_id),
  -- The status and its who/when columns agree.
  -- (An approved order that is later cancelled keeps who approved it.)
  CONSTRAINT po_approval_recorded CHECK (status NOT IN ('approved', 'received') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CONSTRAINT po_cancel_recorded   CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL))
);

CREATE INDEX inventory_purchase_orders_status ON inventory.purchase_orders (org_id, status, created_at DESC);

CREATE TABLE inventory.purchase_order_lines (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  po_id       integer       NOT NULL,
  line_no     integer       NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id  integer       NOT NULL,
  quantity    integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed on THIS order: a deliberate copy, so a later change to
  -- products.unit_cost doesn't rewrite an order already sent.
  unit_cost   numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id)      REFERENCES inventory.purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES inventory.products (org_id, product_id)
);

CREATE TABLE inventory.stock_movements (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  movement_id  bigint      GENERATED ALWAYS AS IDENTITY,
  product_id   integer     NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('receipt', 'sale', 'adjustment')),
  -- Signed change to stock: receipts add, sales take away, adjustments either.
  quantity     integer     NOT NULL CHECK (quantity <> 0 AND abs(quantity) <= 100000),
  -- Why (required for an adjustment: "damaged", "count correction", ...).
  reason       text        NOT NULL DEFAULT '' CHECK (length(reason) <= 200),
  -- The purchase order a receipt came from, if any.
  po_id        integer,
  created_by   text        NOT NULL CHECK (created_by <> ''),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES inventory.products (org_id, product_id),
  FOREIGN KEY (org_id, po_id)      REFERENCES inventory.purchase_orders (org_id, po_id),
  CONSTRAINT movement_sign CHECK (
    (kind = 'receipt' AND quantity > 0) OR (kind = 'sale' AND quantity < 0)
    OR (kind = 'adjustment' AND reason <> '')
  )
);

-- Summing one product's ledger, and the recent movements, stay fast.
CREATE INDEX inventory_movements_product ON inventory.stock_movements (org_id, product_id);
CREATE INDEX inventory_movements_recent  ON inventory.stock_movements (org_id, created_at DESC);

CREATE TABLE inventory.reorder_playbook (
  org_id              text          PRIMARY KEY CHECK (org_id <> ''),
  -- Orders above this total (PKR) need a manager's approval before sending;
  -- the playbook skill quotes it. Every order is approved by a manager anyway.
  approval_threshold  numeric(14,2) NOT NULL DEFAULT 0 CHECK (approval_threshold >= 0),
  -- ["...", "..."], at most 10 short rules, in order.
  reorder_rules       jsonb         NOT NULL DEFAULT '[]'
                      CHECK (jsonb_typeof(reorder_rules) = 'array' AND jsonb_array_length(reorder_rules) <= 10
                             AND octet_length(reorder_rules::text) <= 4000),
  -- ["Name (role)", ...], at most 5.
  approvers           jsonb         NOT NULL DEFAULT '[]'
                      CHECK (jsonb_typeof(approvers) = 'array' AND jsonb_array_length(approvers) <= 5
                             AND octet_length(approvers::text) <= 1000),
  version             integer       NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by          text          NOT NULL CHECK (updated_by <> ''),
  updated_at          timestamptz   NOT NULL DEFAULT now()
);

COMMENT ON TABLE inventory.stock_movements IS 'The stock ledger: receipts, sales and adjustments. Stock on hand = sum(quantity) per product.';
COMMENT ON TABLE inventory.reorder_playbook IS 'Each company''s reorder rules and approvers, as plain data; the company''s reorder-playbook skill is built from it.';

-- Least privilege for the Worker's connector role (no DELETE, no TRUNCATE).
GRANT USAGE ON SCHEMA inventory TO stockroom_app;
GRANT SELECT ON ALL TABLES IN SCHEMA inventory TO stockroom_app;
GRANT INSERT ON inventory.stock_movements, inventory.purchase_orders, inventory.purchase_order_lines TO stockroom_app;
GRANT UPDATE (status, approved_by, approved_at, cancelled_by, cancelled_at) ON inventory.purchase_orders TO stockroom_app;
GRANT INSERT, UPDATE ON inventory.reorder_playbook TO stockroom_app;
-- Identity columns draw from their own sequences.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA inventory TO stockroom_app;

DO $$
DECLARE
  t   regclass;
  who text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'inventory.suppliers', 'inventory.products', 'inventory.stock_movements',
    'inventory.purchase_orders', 'inventory.purchase_order_lines', 'inventory.reorder_playbook'
  ]::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING      (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
    -- As in 0007: no role may TRUNCATE, which row-level security can't stop.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER', t);
    FOR who IN
      SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
        LEFT JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = t AND a.privilege_type = 'TRUNCATE'
    LOOP
      EXECUTE format('REVOKE TRUNCATE ON %s FROM %s', t, who);
    END LOOP;
  END LOOP;
END $$;
