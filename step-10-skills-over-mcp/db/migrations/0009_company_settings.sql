-- 0009_company_settings
--
-- PER-COMPANY SETTINGS (book lesson 19.11): one row per company, read by
-- get_company_settings and changed only by an admin with
-- update_company_settings. Settings are data, not code: no company gets its
-- own branch of the server.
--
-- A company with no row uses the documented defaults (src/settings.ts), which
-- is what every new company starts with; the first update creates its row.
-- The server caches each company's settings in Workers KV under
-- org:<orgId>:settings and deletes that key on every update.
--
-- Like every company table it carries org_id, has row-level security forced
-- (0007), and runs on every tenant database (npm run db:migrate:all), so an
-- enterprise company's settings live in its own database.

CREATE TABLE public.company_settings (
  org_id            text PRIMARY KEY CHECK (org_id <> ''),
  -- ISO 4217 code. Stored for reports and later steps; today's sales tools
  -- still quote amounts in PKR, the currency the data was recorded in.
  currency          char(3) NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's fiscal year starts, 1 to 12 (July in Pakistan).
  fiscal_year_start smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  -- Orders worth at least this much count as large orders; 0 means none do.
  sales_threshold   numeric(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed them (D1; no FK).
  updated_by        text NOT NULL CHECK (updated_by <> '')
);

COMMENT ON TABLE public.company_settings IS 'Each company''s settings: currency, fiscal year start and large-order threshold. No row means the defaults.';

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change the caller's own row; never delete it.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;

-- TRUNCATE ignores row-level security, so nobody gets it (as in 0007).
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, CURRENT_USER;
