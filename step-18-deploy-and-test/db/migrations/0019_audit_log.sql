-- 0019_audit_log
--
-- SECURITY (step 16): an audit log of every tool call.
--
-- public.audit_log: one row per tools/call that reached a tool (and tasks
-- update/cancel), written by src/audit.ts after the tool answered.
--   - actor is the verified user ID, or a service identity such as
--     'service:import-dlq' (src/service-identity.ts) for work with no person.
--   - tool is the tool's name; result is ok, error or input_required (a
--     confirmation was asked for); request_id ties it to the request's logs.
--   - Deliberately NO arguments, names, emails, amounts or results: an audit
--     row says who did what and when, never with which personal data, and it
--     can never hold a secret or a token.
--
-- ADDITIVE ONLY. Step 16 shares the step-11 branch (and step 10's enterprise
-- database) with steps 10 to 15: one new table their code never touches.
--
-- Same row-level security as every business table (0007, 0018): forced, one
-- policy on app.tenant_id in USING and WITH CHECK, failing closed, no
-- TRUNCATE. The connector role may only INSERT: it can't read, change or
-- delete the log, so a compromised Worker can't hide what it did. The owner
-- reads it (with the company set) for an investigation.
-- Runs on every tenant database (npm run db:migrate:all).

CREATE TABLE public.audit_log (
  audit_id   uuid        NOT NULL DEFAULT gen_random_uuid(),
  org_id     text        NOT NULL CHECK (org_id <> ''),
  actor      text        NOT NULL CHECK (actor ~ '^[A-Za-z0-9:_-]{1,100}$'),
  tool       text        NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_/]{0,63}$'),
  result     text        NOT NULL CHECK (result IN ('ok', 'error', 'input_required')),
  request_id uuid        NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

COMMENT ON TABLE public.audit_log IS
  'Audit log (step 16): who called which tool, when, with what result. No arguments or personal data. Insert-only for the connector role.';

CREATE INDEX audit_log_org_at ON public.audit_log (org_id, at DESC);

GRANT INSERT ON public.audit_log TO stockroom_app;

DO $$
DECLARE
  t   regclass := 'public.audit_log';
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
