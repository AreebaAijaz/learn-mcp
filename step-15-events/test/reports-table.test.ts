import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { asOwnerFor } from "./helpers/owner";

// STEP 13, stage 2: the reports table (db/migrations/0015) under row-level
// security, tried for real as the connector role stockroom_app through the
// HYPERDRIVE binding, exactly the way the Workflow's steps reach it. The
// catalog-wide checks (forced RLS, one policy with USING and WITH CHECK, no
// TRUNCATE, the role's rights) are in row-level-security.test.ts and
// connector-role.test.ts, which list public.reports too.

const A = `org_rpt_a_${crypto.randomUUID().slice(0, 8)}`;
const B = `org_rpt_b_${crypto.randomUUID().slice(0, 8)}`;
const scope = (orgId: string) => ({ orgId, database: "HYPERDRIVE" as const });

/** A short run code like the tools make: 10 capital letters and digits. */
const runCode = () => crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();

/** Inserts a report as the connector role, with `orgId` set for row-level security. */
const insertReport = (asOrg: string, rowOrg: string, runId: string) =>
  forTenant(scope(asOrg), (db) =>
    db.query(
      `INSERT INTO reports (org_id, run_id, requested_by, year, status, current_step)
       VALUES ($1, $2, 'user-1', 2026, 'queued', 'waiting to start')`,
      [rowOrg, runId],
    ),
  );

/** The SQLSTATE a statement fails with, or undefined if it succeeded. */
const codeOf = (p: Promise<unknown>) => p.then(() => undefined, (e: { code?: string }) => e.code);

describe("reports under row-level security", () => {
  it("a company sees its own report and another company sees nothing, whatever the WHERE says", async () => {
    const run = runCode();
    await insertReport(A, A, run);
    const asA = await forTenant(scope(A), (db) => db.query<{ run_id: string }>("SELECT run_id FROM reports WHERE run_id = $1", [run]));
    expect(asA).toEqual([{ run_id: run }]);
    // B asks for A's run by its code AND by A's company: still no rows.
    const asB = await forTenant(scope(B), (db) => db.query("SELECT * FROM reports WHERE run_id = $1 OR org_id = $2", [run, A]));
    expect(asB).toEqual([]);
    // B can't change it either: the UPDATE matches no row.
    const updated = await forTenant(scope(B), (db) => db.query("UPDATE reports SET status = 'failed' WHERE run_id = $1 RETURNING run_id", [run]));
    expect(updated).toEqual([]);
    const [row] = await asOwnerFor(A, (q) => q("SELECT status FROM reports WHERE org_id = $1 AND run_id = $2", [A, run]));
    expect(row.status).toBe("queued");
  });

  it("refuses a row for another company (WITH CHECK), even with the right run code", async () => {
    // 42501: new row violates row-level security policy.
    expect(await codeOf(insertReport(A, B, runCode()))).toBe("42501");
  });

  it("refuses an update that would move a report to another company", async () => {
    const run = runCode();
    await insertReport(A, A, run);
    expect(await codeOf(forTenant(scope(A), (db) => db.query("UPDATE reports SET org_id = $1 WHERE run_id = $2", [B, run])))).toBe("42501");
  });

  it("shows nothing and accepts nothing on a connection with no company set", async () => {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    client.on("error", () => {});
    await client.connect();
    try {
      expect((await client.query("SELECT count(*)::int AS n FROM reports")).rows[0].n).toBe(0);
      const error = await client
        .query("INSERT INTO reports (org_id, run_id, requested_by, year, status) VALUES ($1, $2, 'u', 2026, 'queued')", [A, runCode()])
        .catch((e: { code?: string }) => e);
      expect((error as { code?: string }).code).toBe("42501");
    } finally {
      await client.end();
    }
  });

  it("refuses DELETE and TRUNCATE for the connector role", async () => {
    const run = runCode();
    await insertReport(A, A, run);
    expect(await codeOf(forTenant(scope(A), (db) => db.query("DELETE FROM reports WHERE run_id = $1", [run])))).toBe("42501");
    expect(await codeOf(forTenant(scope(A), (db) => db.query("TRUNCATE reports")))).toBe("42501");
  });

  it("makes a run code unique per company: the same code in two companies is two runs, twice in one is refused", async () => {
    const run = runCode();
    await insertReport(A, A, run);
    await insertReport(B, B, run);
    expect(await codeOf(insertReport(A, A, run))).toBe("23505");
  });

  it("lets a retried step upsert the same row instead of adding a second one", async () => {
    const run = runCode();
    const upsert = (status: string) =>
      forTenant(scope(A), (db) =>
        db.query(
          `INSERT INTO reports (org_id, run_id, requested_by, year, status) VALUES ($1, $2, 'user-1', 2026, $3)
           ON CONFLICT (org_id, run_id) DO UPDATE SET status = EXCLUDED.status, updated_at = now()`,
          [A, run, status],
        ),
      );
    await upsert("reading");
    await upsert("computing");
    await upsert("computing");
    const rows = await asOwnerFor(A, (q) => q("SELECT status FROM reports WHERE org_id = $1 AND run_id = $2", [A, run]));
    expect(rows).toEqual([{ status: "computing" }]);
  });

  it("keeps published and refused honest: a published report has a time, a refused one a reason", async () => {
    const run = runCode();
    await insertReport(A, A, run);
    const set = (sql: string) => codeOf(forTenant(scope(A), (db) => db.query(sql + " WHERE run_id = $1", [run])));
    // 23514: check constraint.
    expect(await set("UPDATE reports SET status = 'published'")).toBe("23514");
    expect(await set("UPDATE reports SET status = 'refused'")).toBe("23514");
    expect(await set("UPDATE reports SET status = 'refused', publish_refused_reason = 'demoted'")).toBeUndefined();
  });
});
