-- 0020_billing
--
-- BILLING (step 20): plans, each company's plan, the Stripe Checkout sessions
-- the server created, and the Stripe events it has already processed.
--
--   public.plans              the three plans and their monthly limits. The
--                             same for every company, so it has no org_id;
--                             the connector role may only read it.
--   public.company_plans      one row per company that ever changed plan (no
--                             row means the free plan). Only the Stripe
--                             webhook handler (src/billing.ts) writes it, with
--                             the company set for row-level security.
--   public.checkout_sessions  every Checkout session the server created, with
--                             the company, the plan and who asked for it. The
--                             webhook finds the company HERE, never from
--                             Stripe metadata or anything a client sent.
--   public.stripe_events      every Stripe event ID applied, so a repeated
--                             delivery changes nothing.
--
-- Billing is Stockroom's own data, like the tenant catalog (0008): the Worker
-- reads and writes it in the SHARED database for every company, dedicated
-- tier included. The tables also exist in each dedicated database (migrations
-- run everywhere) but stay empty there.
--
-- ADDITIVE ONLY. Step 20 shares the step-11 branch (and step 10's enterprise
-- database) with steps 10 to 19: four new tables their code never touches.
--
-- Row-level security as everywhere else (0007): forced, one tenant_isolation
-- policy on app.tenant_id in USING and WITH CHECK, no TRUNCATE. Two additions:
--   - plans: readable by everyone (it holds no company's data);
--   - checkout_sessions: a second, READ-ONLY policy for the webhook, which
--     arrives with no signed-in user and so no company. It shows the one row
--     whose session_id or subscription_id equals app.billing_lookup, which
--     only db.ts's companyForBillingObject() sets, in a READ ONLY transaction
--     that sets no company. So the lookup can return that one row's company
--     and nothing else, and no other table shows it anything.
-- Runs on every tenant database (npm run db:migrate:all).

CREATE TABLE public.plans (
  plan_id         text    PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name            text    NOT NULL,
  -- Usage units a company may use per calendar month (UTC). One tool call is
  -- one unit; a sales report is one unit per month it covers.
  monthly_units   integer NOT NULL CHECK (monthly_units > 0),
  -- Shown to the user; Stripe's price is what is actually charged.
  price_usd_cents integer NOT NULL CHECK (price_usd_cents >= 0),
  -- Order of the plans: a change to a lower rank is a downgrade.
  rank            integer NOT NULL UNIQUE
);

COMMENT ON TABLE public.plans IS 'Billing plans (step 20) and their monthly usage limits. The same for every company.';

INSERT INTO public.plans (plan_id, name, monthly_units, price_usd_cents, rank) VALUES
  ('free', 'Free',    500,    0, 0),
  ('pro',  'Pro',    5000, 2900, 1),
  ('team', 'Team',  25000, 9900, 2);

CREATE TABLE public.company_plans (
  org_id                 text        PRIMARY KEY CHECK (org_id <> ''),
  plan_id                text        NOT NULL REFERENCES public.plans (plan_id),
  -- Stripe's subscription status as last applied (active, canceled, ...).
  status                 text        NOT NULL CHECK (status ~ '^[a-z_]{1,30}$'),
  stripe_customer_id     text        CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,200}$'),
  stripe_subscription_id text        CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,200}$'),
  -- The `created` time (Unix seconds) of the Stripe event applied last. An
  -- event created earlier than this is older than the plan already applied,
  -- and is ignored.
  last_event_created     bigint      NOT NULL,
  -- When the plan last went DOWN (a cancellation or a lower plan). Queued
  -- work started before this stops at its next run-time check.
  downgraded_at          timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.company_plans IS 'Each company''s plan (step 20). No row means the free plan. Written only from verified Stripe events.';

CREATE TABLE public.checkout_sessions (
  session_id      text        PRIMARY KEY CHECK (session_id ~ '^cs_[A-Za-z0-9_]{1,250}$'),
  org_id          text        NOT NULL CHECK (org_id <> ''),
  plan_id         text        NOT NULL REFERENCES public.plans (plan_id) CHECK (plan_id <> 'free'),
  -- The owner or admin who asked for it (a Better Auth user ID).
  requested_by    text        NOT NULL CHECK (requested_by ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- Filled from the verified checkout.session.completed event, so later
  -- subscription events (cancelled, updated) find the same company.
  subscription_id text        UNIQUE CHECK (subscription_id ~ '^sub_[A-Za-z0-9]{1,200}$'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);

COMMENT ON TABLE public.checkout_sessions IS 'Stripe Checkout sessions created by the server (step 20): the source of truth for which company a payment belongs to.';

CREATE INDEX checkout_sessions_org ON public.checkout_sessions (org_id, created_at DESC);

CREATE TABLE public.stripe_events (
  event_id    text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  org_id      text        NOT NULL CHECK (org_id <> ''),
  type        text        NOT NULL CHECK (type ~ '^[a-z_.]{1,100}$'),
  created     bigint      NOT NULL,
  -- applied, or why it changed nothing (older_than_applied, other_subscription, ...).
  outcome     text        NOT NULL CHECK (outcome ~ '^[a-z_]{1,40}$'),
  received_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.stripe_events IS 'Stripe events already processed (step 20), so each one is applied once.';

GRANT SELECT ON public.plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.company_plans, public.checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON public.stripe_events TO stockroom_app;

DO $$
DECLARE
  t   regclass;
  who text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.plans', 'public.company_plans', 'public.checkout_sessions', 'public.stripe_events']::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    IF t = 'public.plans'::regclass THEN
      -- No company's data: everyone may read it, nobody but the owner may change it
      -- (the connector role has SELECT only).
      EXECUTE format('CREATE POLICY plans_readable ON %s AS PERMISSIVE FOR SELECT TO PUBLIC USING (true)', t);
    ELSE
      EXECUTE format(
        $p$CREATE POLICY tenant_isolation ON %s
             AS PERMISSIVE FOR ALL TO PUBLIC
             USING      (org_id = current_setting('app.tenant_id', true))
             WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
        t);
    END IF;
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

-- The webhook's one narrow lookup (see the header). SELECT only, so it can
-- never write; it matches nothing when app.billing_lookup is unset or empty.
CREATE POLICY billing_lookup ON public.checkout_sessions
  AS PERMISSIVE FOR SELECT TO PUBLIC
  USING (
    coalesce(current_setting('app.billing_lookup', true), '') <> ''
    AND (session_id = current_setting('app.billing_lookup', true)
         OR subscription_id = current_setting('app.billing_lookup', true))
  );
