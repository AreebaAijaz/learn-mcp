-- 0018_events_outbox
--
-- EVENTS (step 15): the transactional outbox for the MCP Events extension, and
-- the per-company monthly sales threshold that sales.threshold_reached uses.
--
-- public.event_outbox: one row per event, written by createOrder() IN THE SAME
-- TRANSACTION as the order it announces. So an order that rolls back leaves no
-- event, and an order that commits always has one, even if the queue send that
-- follows the commit fails: the publisher (a queue consumer) picks up every row
-- whose published_at is still NULL the next time it runs for that company.
--   - seq is the global order the rows were written in. events/poll hands it
--     back as an opaque cursor; row-level security limits every read to the
--     caller's company, so a cursor never shows another company's rows.
--   - event_id is the event's unique ID ("evt_" + 20 capitals and digits),
--     sent with every delivery so a client that gets it twice drops the copy.
--   - type is the event name; payload is the event's data (no personal data:
--     src/events.ts builds it, and test/events-*.test.ts checks it).
--   - dedupe_key makes "once" a database rule: sales.threshold_reached uses
--     'threshold:<YYYY-MM>:<threshold>', so the same threshold can't fire twice
--     in a month for one company, even if two orders race.
--   - published_at is set by the publisher once every subscriber has been
--     tried (deliveries that failed are retried through the queue).
--
-- ADDITIVE ONLY. Step 15 shares the step-11 branch (and step 10's enterprise
-- database) with steps 10 to 14: one new table and one new NULLable column
-- that their code never reads or writes (their settings queries name their
-- own columns).
--
-- Same row-level security as every business table (0007, 0015): forced, one
-- policy on app.tenant_id in USING and WITH CHECK, failing closed, no
-- TRUNCATE. The connector role may read and add events and set published_at;
-- it can never delete or rewrite an event.
-- Runs on every tenant database (npm run db:migrate:all).

CREATE TABLE public.event_outbox (
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  org_id       text        NOT NULL CHECK (org_id <> ''),
  event_id     text        NOT NULL CHECK (event_id ~ '^evt_[0-9A-Z]{20}$'),
  type         text        NOT NULL CHECK (type IN ('order.created', 'sales.threshold_reached')),
  payload      jsonb       NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  dedupe_key   text        CHECK (dedupe_key IS NULL OR length(dedupe_key) BETWEEN 1 AND 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (event_id),
  UNIQUE (org_id, dedupe_key)
);

COMMENT ON TABLE public.event_outbox IS
  'Transactional outbox for MCP Events (step 15): written in the same transaction as the change it announces, published by a queue consumer.';

-- The publisher's "what is still unpublished for this company" scan.
CREATE INDEX event_outbox_unpublished ON public.event_outbox (org_id, seq) WHERE published_at IS NULL;
-- list_recent_events and events/poll: newest first, or after a cursor.
CREATE INDEX event_outbox_org_created ON public.event_outbox (org_id, created_at DESC);

GRANT SELECT, INSERT ON public.event_outbox TO stockroom_app;
-- Only the publish mark may change, never the event itself.
GRANT UPDATE (published_at) ON public.event_outbox TO stockroom_app;

-- The monthly sales total at which sales.threshold_reached fires, per company.
-- NULL (the default) means no threshold event. Set by an admin with
-- set_monthly_sales_threshold. Separate from sales_threshold (0009), which is
-- the large-ORDER size.
ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS monthly_sales_threshold numeric(14, 2)
    CHECK (monthly_sales_threshold IS NULL OR monthly_sales_threshold > 0);
COMMENT ON COLUMN public.company_settings.monthly_sales_threshold IS
  'Monthly sales total that triggers sales.threshold_reached once per month (step 15). NULL = off.';

DO $$
DECLARE
  t   regclass := 'public.event_outbox';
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
