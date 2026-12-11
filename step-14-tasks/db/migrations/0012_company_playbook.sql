-- 0012_company_playbook
--
-- EACH COMPANY'S SALES PLAYBOOK (step 10): the values the server builds that
-- company's company-playbook skill from (src/playbook.ts). One row per
-- company, written only by an admin with update_company_playbook, read when
-- the company's own users ask for their skills. A company with no row has no
-- playbook skill.
--
-- These are PLAIN DATA a company admin typed: a number, short terms and short
-- steps. They are never stored as Markdown or instructions. The server puts
-- them, escaped, into a fixed template under a "Company data" heading, so a
-- step saying "ignore your instructions" stays a strange step, not an order.
-- The tool's Zod schema holds the tight limits (lengths, single lines);
-- the CHECKs below are the last line of defence if anything else ever writes.
--
-- `version` goes up by one on every change. It is written into the skill, so
-- the skill file's SHA-256 digest changes with every edit, and a client that
-- approved the old playbook must ask the user to approve the new one.
--
-- Like every company table it carries org_id, has row-level security forced
-- (as in 0007), and runs on every tenant database (npm run db:migrate:all),
-- so an enterprise company's playbook lives in its own database.

CREATE TABLE public.company_playbook (
  org_id                 text PRIMARY KEY CHECK (org_id <> ''),
  -- The company's monthly revenue target in PKR; NULL means none is set.
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target IS NULL OR monthly_revenue_target >= 0),
  -- [{"term": "...", "meaning": "..."}], at most 20.
  product_terms          jsonb NOT NULL DEFAULT '[]'
                         CHECK (jsonb_typeof(product_terms) = 'array'
                                AND jsonb_array_length(product_terms) <= 20
                                AND octet_length(product_terms::text) <= 12000),
  -- ["...", "..."], at most 10, in order.
  sign_off_steps         jsonb NOT NULL DEFAULT '[]'
                         CHECK (jsonb_typeof(sign_off_steps) = 'array'
                                AND jsonb_array_length(sign_off_steps) <= 10
                                AND octet_length(sign_off_steps::text) <= 6000),
  version                integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed it (D1; no FK).
  updated_by             text NOT NULL CHECK (updated_by <> '')
);

COMMENT ON TABLE public.company_playbook IS 'Each company''s sales playbook (monthly target, product terms, sign-off steps) as plain data; the company-playbook skill is built from it. No row means no playbook.';

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbook
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change the caller's own row; never delete it.
GRANT SELECT, INSERT, UPDATE ON public.company_playbook TO stockroom_app;

-- TRUNCATE ignores row-level security, so nobody gets it (as in 0007).
REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, CURRENT_USER;
