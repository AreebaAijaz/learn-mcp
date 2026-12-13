import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asOwner, asOwnerFor } from "./helpers/owner";

// Row-level security (db/migrations/0007) and the gaps it leaves (book lesson
// 19.10), checked from Postgres's own catalog, plus the two things it can't
// stop by itself: a transaction with no company set, and TRUNCATE.

/** Every table in the business schemas that holds company rows: all with an org_id column. */
async function companyTables(): Promise<string[]> {
  const rows = await asOwner<{ t: string }>(
    `SELECT c.table_schema || '.' || c.table_name AS t
       FROM information_schema.columns c
       JOIN information_schema.tables tb USING (table_schema, table_name)
      WHERE c.column_name = 'org_id' AND tb.table_type = 'BASE TABLE'
        AND c.table_schema IN ('public', 'staging', 'inventory')
      ORDER BY 1`,
  );
  return rows.map((r) => r.t);
}

// Every table with an org_id. Step 7 added the tenant catalog (0008) and the
// per-company settings (0009); step 8 the policy documents and passages
// (0010); step 10 the company playbook (0012); step 12 the bulk imports and
// their rows (0014); step 13 the year-end reports (0015); step 15 the events
// outbox (0018); step 16 the audit log (0019); step 20 the company plans,
// checkout sessions and processed Stripe events (0020); step 21 the six
// Stockroom Inventory tables in the new inventory schema (0021). All carry
// org_id, so all must be here.
const EXPECTED_TABLES = [
  "inventory.products",
  "inventory.purchase_order_lines",
  "inventory.purchase_orders",
  "inventory.reorder_playbook",
  "inventory.stock_movements",
  "inventory.suppliers",
  "public.audit_log",
  "public.categories",
  "public.checkout_sessions",
  "public.company_plans",
  "public.company_playbook",
  "public.company_settings",
  "public.customers",
  "public.event_outbox",
  "public.import_rows",
  "public.imports",
  "public.order_counters",
  "public.order_items",
  "public.orders",
  "public.policy_documents",
  "public.policy_passages",
  "public.products",
  "public.reports",
  "public.stripe_events",
  "public.tenants",
  "staging.flat_sales",
];

const TENANT_EXPR = "(org_id = current_setting('app.tenant_id'::text, true))";

// The ONE exception to "one policy per table" (step 20, 0020_billing.sql).
// Stripe's webhook arrives with no signed-in user, so no company is set; it
// must find which company owns a Stripe session before it can set one. This
// read-only policy shows only the row whose session or subscription ID equals
// app.billing_lookup, and nothing when that setting is unset or empty. Only
// companyForBillingObject() in src/db.ts sets it (architecture rule R2), in a
// READ ONLY transaction. Permissive policies are OR-ed, so this does widen
// checkout_sessions: that is why it is pinned here exactly, text and all.
const BILLING_LOOKUP_EXPR =
  "((COALESCE(current_setting('app.billing_lookup'::text, true), ''::text) <> ''::text) AND " +
  "((session_id = current_setting('app.billing_lookup'::text, true)) OR " +
  "(subscription_id = current_setting('app.billing_lookup'::text, true))))";
const BILLING_LOOKUP_POLICY = {
  t: "public.checkout_sessions",
  policy: "billing_lookup",
  permissive: "PERMISSIVE",
  roles: ["public"],
  cmd: "SELECT",
  using: BILLING_LOOKUP_EXPR,
  check: null,
};

/** A raw connection as the connector role through Hyperdrive, with NO company set. */
async function connectorWithoutCompany<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

describe("row-level security, from the catalog", () => {
  it("covers every table that holds company rows, including any added later", async () => {
    // A new table with an org_id joins this list by itself, so the checks
    // below fail until a migration gives it the same protection.
    expect(await companyTables()).toEqual(EXPECTED_TABLES);
  });

  it("is enabled AND forced on every one of them", async () => {
    const rows = await asOwner<{ t: string; enabled: boolean; forced: boolean }>(
      `SELECT t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
         FROM unnest($1::text[]) AS t JOIN pg_class c ON c.oid = t::regclass ORDER BY t`,
      [await companyTables()],
    );
    expect(rows).toEqual(EXPECTED_TABLES.map((t) => ({ t, enabled: true, forced: true })));
  });

  it("has exactly one policy per table, for every role, with the company check in USING and WITH CHECK, plus only the read-only billing_lookup exception", async () => {
    const rows = await asOwner<{ t: string; policy: string; permissive: string; roles: string[]; cmd: string; using: string; check: string | null }>(
      `SELECT p.schemaname || '.' || p.tablename AS t, p.policyname AS policy, p.permissive,
              p.roles::text[] AS roles, p.cmd, p.qual AS using, p.with_check AS check
         FROM pg_policies p
        WHERE p.schemaname IN ('public', 'staging', 'inventory')
          AND (p.schemaname || '.' || p.tablename) = ANY($1::text[])
        ORDER BY 1, 2`,
      [EXPECTED_TABLES],
    );
    // A policy whose WITH CHECK is `true` would let a company write rows for
    // another; a second, permissive policy would widen the first (permissive
    // policies are OR-ed together). Both fail here. The one allowed extra is
    // billing_lookup on checkout_sessions, SELECT only, pinned word for word:
    // any other extra policy, on any company table, fails.
    const expected = EXPECTED_TABLES.flatMap((t) => {
      const tenant = { t, policy: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "ALL", using: TENANT_EXPR, check: TENANT_EXPR };
      // "billing_lookup" sorts before "tenant_isolation".
      return t === BILLING_LOOKUP_POLICY.t ? [BILLING_LOOKUP_POLICY, tenant] : [tenant];
    });
    expect(rows).toEqual(expected);
  });

  it("has no policy on a table without company rows except plans_readable on the public price list", async () => {
    // public.plans (0020) holds the three plans and their prices, no org_id:
    // anyone may read it, and the connector has SELECT only.
    const rows = await asOwner<{ t: string; policy: string; cmd: string; using: string; check: string | null }>(
      `SELECT p.schemaname || '.' || p.tablename AS t, p.policyname AS policy, p.cmd, p.qual AS using, p.with_check AS check
         FROM pg_policies p
        WHERE p.schemaname IN ('public', 'staging', 'inventory')
          AND NOT (p.schemaname || '.' || p.tablename) = ANY($1::text[])
        ORDER BY 1, 2`,
      [EXPECTED_TABLES],
    );
    expect(rows).toEqual([{ t: "public.plans", policy: "plans_readable", cmd: "SELECT", using: "true", check: null }]);
  });
});

describe("TRUNCATE, which row-level security does not stop", () => {
  it("is granted to no role on any company table: not the owner, not stockroom_app", async () => {
    const rows = await asOwner<{ t: string; owner: boolean; connector: boolean; anyone: string[] }>(
      `SELECT t,
              has_table_privilege(current_user, t, 'TRUNCATE')   AS owner,
              has_table_privilege('stockroom_app', t, 'TRUNCATE') AS connector,
              coalesce((SELECT array_agg(g ORDER BY g)
                          FROM (SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE r.rolname::text END AS g
                                  FROM pg_class c
                                  CROSS JOIN LATERAL aclexplode(c.relacl) AS a
                                  LEFT JOIN pg_roles r ON r.oid = a.grantee
                                 WHERE c.oid = t::regclass AND a.privilege_type = 'TRUNCATE') AS grantees), '{}') AS anyone
         FROM unnest($1::text[]) AS t ORDER BY t`,
      [await companyTables()],
    );
    expect(rows).toEqual(EXPECTED_TABLES.map((t) => ({ t, owner: false, connector: false, anyone: [] })));
  });

  it("is refused for real to the owner role (tried inside a transaction that is rolled back)", async () => {
    const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
    client.on("error", () => {});
    await client.connect();
    try {
      for (const t of EXPECTED_TABLES) {
        // If TRUNCATE were allowed, the ROLLBACK below would undo it, so the
        // shared test data is safe either way.
        await client.query("BEGIN");
        const error = await client.query(`TRUNCATE ${t} CASCADE`).catch((e: unknown) => e);
        await client.query("ROLLBACK");
        expect((error as { code?: string } | undefined)?.code, t).toBe("42501");
      }
    } finally {
      await client.end();
    }
  });

  it("is refused for real to stockroom_app", async () => {
    await connectorWithoutCompany(async (c) => {
      for (const t of EXPECTED_TABLES) {
        const error = await c.query(`TRUNCATE ${t}`).catch((e: unknown) => e);
        expect((error as { code?: string } | undefined)?.code, t).toBe("42501");
      }
    });
  });
});

describe("failing closed", () => {
  it("shows a connection with no company set no rows at all", async () => {
    await connectorWithoutCompany(async (c) => {
      // The audit log (0019) is insert-only: the connector can't read it at all
      // (connector-role.test.ts), so it has no rows to show here.
      for (const t of EXPECTED_TABLES.filter((t) => t !== "public.audit_log")) {
        const { rows } = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
        expect(rows[0]!.n, t).toBe(0);
      }
    });
  });

  it("refuses a write with no company set", async () => {
    await connectorWithoutCompany(async (c) => {
      const error = await c
        .query("INSERT INTO order_counters (org_id, last_number) VALUES ('org_demo', 1)")
        .catch((e: unknown) => e);
      expect(String((error as Error).message)).toMatch(/row-level security/);
    });
  });

  it("forgets the company when its transaction ends, so a reused connection carries nothing over", async () => {
    await connectorWithoutCompany(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', 'org_demo', true)");
      const inside = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
      await c.query("COMMIT");
      // Same connection, next transaction: what Hyperdrive's next request would get.
      const after = await c.query<{ n: number; tenant: string | null }>(
        "SELECT count(*)::int AS n, nullif(current_setting('app.tenant_id', true), '') AS tenant FROM orders",
      );
      expect(inside.rows[0]!.n).toBe(367);
      expect(after.rows[0]).toEqual({ n: 0, tenant: null });
    });
  });
});

describe("other ways round row-level security (lesson 19.10)", () => {
  it("has no SECURITY DEFINER function in the business schemas", async () => {
    // A SECURITY DEFINER function runs as its owner, who bypasses the policies.
    const rows = await asOwner<{ f: string }>(
      `SELECT n.nspname || '.' || p.proname AS f
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname IN ('public', 'staging', 'inventory')`,
    );
    expect(rows).toEqual([]);
  });

  it("lets stockroom_app run no SECURITY DEFINER function anywhere outside the system schemas", async () => {
    const rows = await asOwner<{ f: string }>(
      `SELECT n.nspname || '.' || p.proname AS f
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg\\_%'
          AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
  });

  it("has no view that runs as its owner, and no materialized view, that stockroom_app can read", async () => {
    // A view without security_invoker reads its tables as the view's owner,
    // and a materialized view is a copy of rows with no policies at all.
    const rows = await asOwner<{ v: string; kind: string }>(
      `SELECT n.nspname || '.' || c.relname AS v, c.relkind::text AS kind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg\\_%'
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
          AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions), false))`,
    );
    expect(rows).toEqual([]);
  });
});

describe("the billing_lookup exception stays narrow (step 20)", () => {
  // Two made-up companies, used only here. B's rows are planted as the owner
  // with B set, and removed afterwards.
  const A = "org_rls_billing_a";
  const B = "org_rls_billing_b";
  const B_SESSION = `cs_test_rlsb_${crypto.randomUUID().replaceAll("-", "")}`;
  const B_SUBSCRIPTION = `sub_rlsb${crypto.randomUUID().replaceAll("-", "")}`;

  beforeAll(async () => {
    await asOwnerFor(B, async (q) => {
      await q(
        `INSERT INTO checkout_sessions (session_id, org_id, plan_id, requested_by, subscription_id)
         VALUES ($1, $2, 'pro', 'user_rls_b', $3)`,
        [B_SESSION, B, B_SUBSCRIPTION],
      );
      await q(
        `INSERT INTO company_plans (org_id, plan_id, status, stripe_subscription_id, last_event_created)
         VALUES ($1, 'pro', 'active', $2, 1)
         ON CONFLICT (org_id) DO UPDATE SET plan_id = 'pro', stripe_subscription_id = $2`,
        [B, B_SUBSCRIPTION],
      );
    });
  });

  afterAll(async () => {
    await asOwnerFor(B, async (q) => {
      await q("DELETE FROM checkout_sessions WHERE org_id = $1", [B]);
      await q("DELETE FROM company_plans WHERE org_id = $1", [B]);
    });
  });

  /** One transaction as the connector role, with company A set and nothing else. */
  async function asCompanyA<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    return connectorWithoutCompany(async (c) => {
      await c.query("BEGIN READ ONLY");
      try {
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
        return await fn(c);
      } finally {
        await c.query("ROLLBACK");
      }
    });
  }

  it("shows company A, with the lookup setting unset, none of company B's checkout_sessions or company_plans", async () => {
    await asCompanyA(async (c) => {
      const setting = await c.query<{ v: string | null }>("SELECT nullif(current_setting('app.billing_lookup', true), '') AS v");
      expect(setting.rows[0]!.v).toBeNull();
      const sessions = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM checkout_sessions WHERE org_id = $1", [B]);
      const plans = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM company_plans WHERE org_id = $1", [B]);
      expect(sessions.rows[0]!.n).toBe(0);
      expect(plans.rows[0]!.n).toBe(0);
    });
  });

  it("returns nothing when company A asks for company B's session ID or subscription ID directly", async () => {
    await asCompanyA(async (c) => {
      const bySession = await c.query("SELECT org_id FROM checkout_sessions WHERE session_id = $1", [B_SESSION]);
      const bySubscription = await c.query("SELECT org_id FROM checkout_sessions WHERE subscription_id = $1", [B_SUBSCRIPTION]);
      const plan = await c.query("SELECT org_id FROM company_plans WHERE stripe_subscription_id = $1", [B_SUBSCRIPTION]);
      expect(bySession.rows).toEqual([]);
      expect(bySubscription.rows).toEqual([]);
      expect(plan.rows).toEqual([]);
    });
  });

  it("with the lookup setting, shows only the one matching checkout_sessions row: never company_plans, and no write", async () => {
    // What companyForBillingObject() does, to show its limits: the setting
    // finds the session's company and nothing more.
    await connectorWithoutCompany(async (c) => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT set_config('app.billing_lookup', $1, true)", [B_SESSION]);
        const all = await c.query<{ session_id: string; org_id: string }>("SELECT session_id, org_id FROM checkout_sessions");
        expect(all.rows).toEqual([{ session_id: B_SESSION, org_id: B }]);
        const plans = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM company_plans");
        expect(plans.rows[0]!.n).toBe(0);
        const updated = await c.query("UPDATE checkout_sessions SET completed_at = now() WHERE session_id = $1", [B_SESSION]);
        expect(updated.rowCount).toBe(0);
      } finally {
        await c.query("ROLLBACK");
      }
    });
  });
});
