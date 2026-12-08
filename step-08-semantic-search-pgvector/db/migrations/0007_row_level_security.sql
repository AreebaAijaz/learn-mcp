-- 0007_row_level_security
--
-- ROW-LEVEL SECURITY (book lessons 19.8 and 19.9): Postgres itself filters
-- every query on a business table to the company set for the current
-- transaction, as a second guard behind the org_id filters in the tools'
-- queries. A tool query that forgets its filter still sees one company only.
--
-- For every table that holds company rows:
--   * ENABLE turns the policies on; with no policy at all, nothing is visible.
--   * FORCE applies them to the table's OWNER too. (On Neon the owner role,
--     neondb_owner, also has BYPASSRLS, which skips policies whatever FORCE
--     says, and only a superuser could remove it. That is one reason the
--     Worker never connects as the owner: it uses stockroom_app, which has no
--     BYPASSRLS; test/connector-role.test.ts proves it.)
--   * ONE policy, for every role (TO PUBLIC, not only stockroom_app):
--       USING      which existing rows a statement may see, update or delete;
--       WITH CHECK which new or changed rows it may write.
--     Both compare org_id with current_setting('app.tenant_id', true). The
--     `true` means "missing is NULL, not an error", and org_id = NULL is never
--     true, so a transaction that set no company sees NOTHING and may write
--     nothing: the policy FAILS CLOSED.
--
-- The company is set per transaction by forTenant() in src/db.ts, with
-- set_config('app.tenant_id', <company from the verified token>, true). The
-- final `true` makes it last until COMMIT or ROLLBACK only, so a pooled
-- connection (Hyperdrive) never carries one company's setting into another
-- request (lesson 19.9).
--
-- Data migrations written AFTER this one see only the company they set, so a
-- migration that moves company rows must set each company in turn (or run as
-- a role that bypasses row-level security, which ours does on Neon).

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products',
    'public.orders', 'public.order_items', 'public.order_counters',
    'staging.flat_sales'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING      (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
  END LOOP;
END $$;

-- TRUNCATE empties a table without looking at rows, so row-level security
-- doesn't apply to it (lesson 19.10): one TRUNCATE would delete every
-- company's data at once. No role may do it, the owner included. The rights
-- can come from several places (the owner's own, PUBLIC, or a role such as
-- Neon's neon_superuser whose rights the owner inherits), so read each
-- table's permission list and revoke TRUNCATE from every role on it.
DO $$
DECLARE
  t   regclass;
  who text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products',
    'public.orders', 'public.order_items', 'public.order_counters',
    'staging.flat_sales'
  ]::regclass[] LOOP
    -- The owner's implicit rights become explicit first, so they can be revoked.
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
