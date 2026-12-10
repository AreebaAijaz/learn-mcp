-- 0014_order_imports
--
-- BULK ORDER IMPORTS (step 12). bulk_import_orders records an import here and
-- puts its rows on a queue in batches of 50; the Worker's queue consumer
-- writes each row's order later, in the background.
--
-- ADDITIVE ONLY: two new tables and one new nullable column. Step 12 shares
-- the step-11 branch (and step 10's enterprise database) with earlier steps,
-- because the Neon project is at its limit of 10 branches; nothing here
-- changes what steps 10 and 11 read or write.
--
-- 1. public.imports: one row per import, for the company of the verified
--    token. created_by is the Better Auth user who started it (from the
--    token). refused_reason is set when the consumer refuses the import
--    because that user was removed or demoted since (authority at run time).
--    Progress is NOT stored here: it is counted from import_rows, so it can
--    never drift from the rows themselves.
--
-- 2. public.import_rows: one row per CSV row that has an outcome, keyed by
--    (org_id, import_id, row_number). This key is what makes the consumer
--    IDEMPOTENT: queue delivery is at least once, and the consumer claims each
--    row here in the same transaction that writes its order, so a message
--    delivered twice (even at the same moment) writes each order once.
--      status 'imported': order_id names the order it became;
--      status 'failed':   reason_code (a word, for summaries) and reason (a
--                         sentence the user can act on) say why.
--
-- 3. orders.import_id: the import an order came from, NULL for orders made any
--    other way. Lets a company find (or later undo) one import's orders.
--
-- Both tables get the same row-level security as every business table (0007):
-- forced, one policy on app.tenant_id, failing closed, and no TRUNCATE.
-- The connector role may read, add and update them, never delete.
-- Runs on every tenant database (npm run db:migrate:all).

CREATE TABLE public.imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  import_id      uuid        NOT NULL,
  created_by     text        NOT NULL CHECK (btrim(created_by) <> ''),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 2000),
  batches        integer     NOT NULL CHECK (batches >= 1),
  created_at     timestamptz NOT NULL DEFAULT now(),
  refused_reason text        CHECK (refused_reason IS NULL OR btrim(refused_reason) <> ''),
  refused_at     timestamptz,
  PRIMARY KEY (org_id, import_id)
);

COMMENT ON TABLE public.imports IS
  'One bulk order import (bulk_import_orders). Progress is counted from import_rows.';

CREATE INDEX imports_org_created_at ON public.imports (org_id, created_at DESC);

CREATE TABLE public.import_rows (
  org_id      text    NOT NULL,
  import_id   uuid    NOT NULL,
  row_number  integer NOT NULL CHECK (row_number BETWEEN 1 AND 2000),
  status      text    NOT NULL CHECK (status IN ('imported', 'failed')),
  order_id    text,
  reason_code text    CHECK (reason_code IN ('invalid_value', 'unknown_name', 'rejected_by_database', 'refused', 'gave_up', 'not_queued')),
  reason      text    CHECK (reason IS NULL OR length(reason) <= 500),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  CHECK ((status = 'failed') = (reason_code IS NOT NULL))
);

COMMENT ON TABLE public.import_rows IS
  'The outcome of each row of an import. The key (org_id, import_id, row_number) makes a retried queue message change nothing.';

ALTER TABLE public.orders ADD COLUMN import_id uuid;

COMMENT ON COLUMN public.orders.import_id IS
  'The bulk import this order came from (bulk_import_orders). NULL for orders made any other way.';

CREATE INDEX orders_org_import_id ON public.orders (org_id, import_id) WHERE import_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON public.imports, public.import_rows TO stockroom_app;

DO $$
DECLARE
  t   regclass;
  who text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows']::regclass[] LOOP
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
