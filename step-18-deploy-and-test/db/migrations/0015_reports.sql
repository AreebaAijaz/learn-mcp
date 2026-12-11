-- 0015_reports
--
-- YEAR-END SALES REPORTS (step 13). start_sales_report records a report here
-- and starts one run of the GenerateSalesReport Workflow; the Workflow's steps
-- fill the row in, wait for an admin's approval, and publish it.
--
-- ADDITIVE ONLY: one new table. Step 13 shares the step-11 branch (and step
-- 10's enterprise database) with steps 10 to 12, because the Neon project is
-- at its limit of 10 branches and the account at its limit of 10 Hyperdrive
-- configs; nothing here changes what those steps read or write.
--
-- public.reports: one row per report run, for the company of the verified
-- token.
--   - run_id is the short code the tools show (like K7M2Q9XR4T). It is unique
--     PER COMPANY (UNIQUE (org_id, run_id)), and every Workflow step writes
--     with INSERT ... ON CONFLICT (org_id, run_id), which is what makes a
--     retried step safe: it updates the same row instead of adding another.
--   - requested_by is the Better Auth user who started the run (from the
--     token); approved_by the admin who approved it (also from a token).
--   - page_totals holds each page's partial totals while the orders are read,
--     keyed by page number, so a retried page overwrites its own entry. The
--     Workflow's step results stay tiny (a count and a cursor) because a step
--     result has a size limit, and raw rows never leave the database.
--   - totals_by_month / _product / _customer are the finished report; summary
--     is the short version the tools show (a few numbers, never raw rows).
--   - publish_refused_reason says why a run ended "refused": the approver was
--     no longer an admin, or the starter no longer a member, when the publish
--     step re-checked them (authority at run time).
--
-- Same row-level security as every business table (0007): forced, one policy
-- on app.tenant_id in USING and WITH CHECK, failing closed, and no TRUNCATE.
-- The connector role may read, add and update reports, never delete them.
-- Runs on every tenant database (npm run db:migrate:all).

CREATE TABLE public.reports (
  org_id                 text        NOT NULL CHECK (org_id <> ''),
  id                     uuid        NOT NULL DEFAULT gen_random_uuid(),
  run_id                 text        NOT NULL CHECK (run_id ~ '^[A-Z0-9]{10}$'),
  requested_by           text        NOT NULL CHECK (btrim(requested_by) <> ''),
  year                   integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status                 text        NOT NULL CHECK (status IN (
                           'queued', 'reading', 'computing', 'saved', 'awaiting_approval',
                           'publishing', 'published', 'refused', 'expired', 'failed')),
  current_step           text        CHECK (current_step IS NULL OR length(current_step) <= 100),
  summary                jsonb,
  totals_by_month        jsonb,
  totals_by_product      jsonb,
  totals_by_customer     jsonb,
  page_totals            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  approved_by            text        CHECK (approved_by IS NULL OR btrim(approved_by) <> ''),
  approved_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  published_at           timestamptz,
  publish_refused_reason text        CHECK (publish_refused_reason IS NULL OR length(publish_refused_reason) BETWEEN 1 AND 500),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, run_id),
  -- A published report says when; a refused one says why; never both.
  CHECK ((status = 'published') = (published_at IS NOT NULL)),
  CHECK ((status = 'refused') = (publish_refused_reason IS NOT NULL))
);

COMMENT ON TABLE public.reports IS
  'One year-end sales report run (GenerateSalesReport Workflow). Steps upsert on (org_id, run_id), so a retried step changes nothing.';

CREATE INDEX reports_org_created_at ON public.reports (org_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON public.reports TO stockroom_app;

DO $$
DECLARE
  t   regclass := 'public.reports';
  who text;
BEGIN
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
END $$;
