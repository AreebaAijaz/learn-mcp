-- 0008_tenants
--
-- THE TENANT CATALOG (TENANCY.md): which isolation tier each company is on,
-- and, for a dedicated company, which Hyperdrive binding reaches its own
-- database. The tenant router (src/tenant.ts) reads it once per request, in the
-- SHARED database, before any tool runs.
--
-- A company with no row is on the shared tier: every new sign-up gets a
-- personal company automatically, and the shared tables are guarded by
-- row-level security. An enterprise company is onboarded by the operator
-- script (scripts/set-tenant.ts), which writes its row BEFORE anyone joins it,
-- so none of its data ever lands in the shared tables.
--
-- The same migrations run on every tenant database (npm run db:migrate:all), so
-- a dedicated database has this table too. It stays empty there and is never
-- read: only the shared database's catalog decides where a company lives.

CREATE TABLE public.tenants (
  org_id             text PRIMARY KEY CHECK (org_id <> ''),
  tier               text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  -- The NAME of a Hyperdrive binding in wrangler.jsonc, never a connection
  -- string. The router also checks it against its own allow-list.
  hyperdrive_binding text CHECK (hyperdrive_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,40}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company names its database; a shared one names none.
  CONSTRAINT tenants_binding_matches_tier CHECK ((tier = 'dedicated') = (hyperdrive_binding IS NOT NULL))
);

COMMENT ON TABLE public.tenants IS 'The tenant catalog: each company''s isolation tier and, if dedicated, the Hyperdrive binding of its own database. No row means shared.';

-- Row-level security like every company table (0007): the connector can read
-- only the row of the company set for the transaction.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The server only reads its own row. Only the operator (the owner role) moves
-- a company between tiers.
GRANT SELECT ON public.tenants TO stockroom_app;

-- TRUNCATE ignores row-level security, so nobody gets it (as in 0007).
REVOKE TRUNCATE ON public.tenants FROM PUBLIC, CURRENT_USER;
