import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { asOwner } from "./helpers/owner";

// The Worker's database role, stockroom_app (db/migrations/0005 and 0006),
// checked two ways: from the catalog, as the owner, and by trying forbidden
// things, as the role itself through the HYPERDRIVE binding. If a later change
// gives the role BYPASSRLS, a write right it doesn't need or the right to
// change the schema, this file fails.

const ROLE = "stockroom_app";

/** The SQLSTATE a statement fails with when run as the connector role. */
async function codeAsConnector(sql: string): Promise<string | undefined> {
  const error = await forTenant({ orgId: "org_demo", database: "HYPERDRIVE" }, (db) => db.query(sql)).catch((e: unknown) => e);
  return (error as { code?: string } | undefined)?.code;
}

const BUSINESS_TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
];

describe("the connector role, from the catalog", () => {
  it("has no BYPASSRLS, superuser, CREATEROLE, CREATEDB or REPLICATION", async () => {
    const [role] = await asOwner(
      `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin, rolinherit
         FROM pg_roles WHERE rolname = $1`,
      [ROLE],
    );
    // rolbypassrls is the one that matters most: true would skip every
    // row-level security policy, whatever the policies say.
    expect(role).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolcanlogin: true,
      rolinherit: false,
    });
  });

  it("is a member of no other role (so not of neon_superuser)", async () => {
    const rows = await asOwner(
      `SELECT g.rolname AS member_of
         FROM pg_auth_members m
         JOIN pg_roles r ON r.oid = m.member
         JOIN pg_roles g ON g.oid = m.roleid
        WHERE r.rolname = $1`,
      [ROLE],
    );
    expect(rows).toEqual([]);
  });

  it("has exactly the rights its tools need: read everything, add orders, count order numbers", async () => {
    const tables = [...BUSINESS_TABLES, "public.order_counters", "public.policy_documents", "public.policy_passages", "public.imports", "public.import_rows", "public.reports", "public.event_outbox", "public.audit_log"];
    const rows = await asOwner<{ t: string; s: boolean; i: boolean; u: boolean; d: boolean; tr: boolean }>(
      `SELECT t,
              has_table_privilege($1, t, 'SELECT')   AS s,
              has_table_privilege($1, t, 'INSERT')   AS i,
              has_table_privilege($1, t, 'UPDATE')   AS u,
              has_table_privilege($1, t, 'DELETE')   AS d,
              has_table_privilege($1, t, 'TRUNCATE') AS tr
         FROM unnest($2::text[]) AS t`,
      [ROLE, tables],
    );
    // create_order (0006) may INSERT orders and their lines, and keep its
    // company's counter. Nothing may be updated, deleted or truncated anywhere
    // else, and no other table may be written at all.
    // add_policy_document (0010) may create or bump a document, and replace
    // its passages: the only DELETE the role has anywhere.
    const writes: Record<string, { i: boolean; u: boolean; d?: boolean }> = {
      "public.orders": { i: true, u: false },
      "public.order_items": { i: true, u: false },
      "public.order_counters": { i: true, u: true },
      "public.policy_documents": { i: true, u: true },
      "public.policy_passages": { i: true, u: false, d: true },
      // bulk imports (0014): record an import and refuse it later, and claim
      // each row then record its order; never delete.
      "public.imports": { i: true, u: true },
      "public.import_rows": { i: true, u: true },
      // year-end reports (0015): the Workflow upserts its run's row and moves
      // it through its statuses; never delete.
      "public.reports": { i: true, u: true },
      // events outbox (0018): add events; never delete. Its only UPDATE right
      // is on the published_at COLUMN, so the table-level check says false
      // (events-outbox.test.ts checks the column right).
      "public.event_outbox": { i: true, u: false },
      // audit log (0019): insert-only. It can't even read its own rows.
      "public.audit_log": { i: true, u: false },
    };
    expect(rows).toEqual(
      tables.map((t) => ({ t, s: t !== "public.audit_log", i: writes[t]?.i ?? false, u: writes[t]?.u ?? false, d: writes[t]?.d ?? false, tr: false })),
    );
  });

  it("can't create anything in either schema, or read the migrations table", async () => {
    const [rights] = await asOwner(
      `SELECT has_schema_privilege($1, 'public', 'CREATE')  AS public_create,
              has_schema_privilege($1, 'staging', 'CREATE') AS staging_create,
              has_table_privilege($1, 'public.schema_migrations', 'SELECT') AS migrations_select`,
      [ROLE],
    );
    expect(rights).toEqual({ public_create: false, staging_create: false, migrations_select: false });
  });
});

describe("the connector role, trying for real through Hyperdrive", () => {
  // 42501 is Postgres's "insufficient privilege". Each statement is refused
  // before it changes anything, so the demo data stays as it is.
  it("is refused writes to the business tables", async () => {
    expect(await codeAsConnector("UPDATE public.products SET list_price = 0 WHERE org_id = 'org_demo'")).toBe("42501");
    expect(await codeAsConnector("DELETE FROM public.orders WHERE org_id = 'org_demo'")).toBe("42501");
    expect(
      await codeAsConnector("INSERT INTO public.categories (org_id, name) VALUES ('org_demo', 'Not allowed')"),
    ).toBe("42501");
  });

  it("is refused TRUNCATE, which row-level security would not stop", async () => {
    expect(await codeAsConnector("TRUNCATE public.order_items")).toBe("42501");
  });

  it("is refused schema changes", async () => {
    expect(await codeAsConnector("CREATE TABLE public.not_allowed (id int)")).toBe("42501");
    expect(await codeAsConnector("ALTER TABLE public.orders ADD COLUMN not_allowed int")).toBe("42501");
  });

  it("is refused the migrations table", async () => {
    expect(await codeAsConnector("SELECT * FROM public.schema_migrations")).toBe("42501");
  });

  it("can still read the demo company's sales", async () => {
    const [row] = await forTenant({ orgId: "org_demo", database: "HYPERDRIVE" }, (db) =>
      db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = 'org_demo'"),
    );
    expect(row?.n).toBe(367);
  });
});
