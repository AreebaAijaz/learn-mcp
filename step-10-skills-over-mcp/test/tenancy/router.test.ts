import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../../src/db";
import { callTool, errorText, seedCompany } from "../helpers/mcp";
import { connectNewUser, type Connection } from "../helpers/oauth";
import { asOwnerFor, ownerClientFor } from "../helpers/owner";
import { countOrders, putOnTier } from "../helpers/tenants";

// Prompt 4: the tenant router. A shared-tier company's queries reach only the
// shared database; a dedicated company's reach only its own database (in the
// tests, a second database on the step-10-test branch bound as
// HYPERDRIVE_ENTERPRISE). The tools are the same for both: only the router
// knows the difference.

vi.setConfig({ testTimeout: 120_000 });

let shared: Connection; // shared tier, data only up to 2026-06-30
let dedicated: Connection; // dedicated tier, the full demo data, in the enterprise database

beforeAll(async () => {
  [shared, dedicated] = await Promise.all([connectNewUser("Router Shared"), connectNewUser("Router Dedicated")]);
  await putOnTier(dedicated.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
  await Promise.all([seedCompany(shared.orgId, "2026-06-30"), seedCompany(dedicated.orgId, undefined, "enterprise")]);
});

describe("the tenant router", () => {
  it("puts the tier in the tenant context", async () => {
    expect((await callTool(shared, "whoami")).result.structuredContent.tier).toBe("shared");
    expect((await callTool(dedicated, "whoami")).result.structuredContent.tier).toBe("dedicated");
  });

  it("answers each company from its own database only", async () => {
    // The data lives in exactly one database per company.
    expect(await countOrders(shared.orgId, "shared")).toBeGreaterThan(0);
    expect(await countOrders(shared.orgId, "enterprise")).toBe(0);
    expect(await countOrders(dedicated.orgId, "enterprise")).toBeGreaterThan(0);
    expect(await countOrders(dedicated.orgId, "shared")).toBe(0);

    // And each company's tools report exactly what its own database holds.
    const summary = async (who: Connection) =>
      (await callTool(who, "get_sales_summary", { group_by: "month" })).result.structuredContent.totals.orders;
    expect(await summary(shared)).toBe(await countOrders(shared.orgId, "shared"));
    expect(await summary(dedicated)).toBe(await countOrders(dedicated.orgId, "enterprise"));
  });

  it("writes a dedicated company's new order to its own database, and a shared company's to the shared one", async () => {
    const order = { customer: "Rawal Retail", order_date: "2026-06-01", items: [{ product: "Sugar 1kg", quantity: 2 }] };
    const before = { s: await countOrders(shared.orgId, "shared"), d: await countOrders(dedicated.orgId, "enterprise") };
    expect((await callTool(dedicated, "create_order", order)).result.isError).toBeFalsy();
    expect((await callTool(shared, "create_order", order)).result.isError).toBeFalsy();
    expect(await countOrders(dedicated.orgId, "enterprise")).toBe(before.d + 1);
    expect(await countOrders(dedicated.orgId, "shared")).toBe(0);
    expect(await countOrders(shared.orgId, "shared")).toBe(before.s + 1);
    expect(await countOrders(shared.orgId, "enterprise")).toBe(0);
  });

  it("reads the schema of a dedicated company's own database", async () => {
    const result = (await callTool(dedicated, "describe_schema")).result;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.tables.map((t: { table: string }) => t.table)).toContain("public.orders");
  });

  it("refuses a company whose catalog row names a binding the code doesn't know", async () => {
    const stray = await connectNewUser("Router Stray");
    // The operator script would refuse this name; plant it as the owner.
    await asOwnerFor(stray.orgId, (q) =>
      q("INSERT INTO public.tenants (org_id, tier, hyperdrive_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_UNKNOWN')", [stray.orgId]),
    );
    // Refused on every tool, before any company data is read.
    for (const name of ["whoami", "list_orders", "describe_schema", "get_company_settings"]) {
      expect(errorText(await callTool(stray, name)), name).toMatch(/database is not set up/);
    }
    expect(await countOrders(stray.orgId, "shared")).toBe(0);
  });

  it("moves a company back to the shared tier when its catalog row is removed", async () => {
    const mover = await connectNewUser("Router Mover");
    await putOnTier(mover.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
    expect((await callTool(mover, "whoami")).result.structuredContent.tier).toBe("dedicated");
    await putOnTier(mover.orgId, "shared");
    expect((await callTool(mover, "whoami")).result.structuredContent.tier).toBe("shared");
  });
});

describe("the tenant catalog", () => {
  it("shows the connector only its own company's row, and lets it change none", async () => {
    const rows = await forTenant({ orgId: dedicated.orgId, database: "HYPERDRIVE" }, (db) =>
      db.query<{ org_id: string }>("SELECT org_id FROM public.tenants"),
    );
    expect(rows.map((r) => r.org_id)).toEqual([dedicated.orgId]);
    const none = await forTenant({ orgId: shared.orgId, database: "HYPERDRIVE" }, (db) => db.query("SELECT org_id FROM public.tenants"));
    expect(none).toEqual([]);

    const write = await forTenant({ orgId: shared.orgId, database: "HYPERDRIVE" }, (db) =>
      db.query("INSERT INTO public.tenants (org_id, tier, hyperdrive_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [shared.orgId]),
    ).catch((e: unknown) => e);
    expect(String(write)).toMatch(/permission denied/);
  });

  it("refuses a binding outside the allow-list, and a company that already has shared data", async () => {
    await expect(putOnTier(shared.orgId, "dedicated", "HYPERDRIVE_OTHER")).rejects.toThrow(/dedicated bindings/);
    await expect(putOnTier(shared.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow(/already has rows/);
    // Still shared, and still answered from the shared database.
    expect((await callTool(shared, "whoami")).result.structuredContent.tier).toBe("shared");
  });

  it("keeps the enterprise test database apart from the shared one", async () => {
    // The owner helper exists for the enterprise database too.
    const client = await ownerClientFor("enterprise");
    try {
      const { rows } = await client.query<{ db: string }>("SELECT current_database() AS db");
      expect(rows[0]!.db).toMatch(/_ent$/);
    } finally {
      await client.end();
    }
    expect(env.TEST_ENTERPRISE_OWNER_DATABASE_URL).not.toBe(env.TEST_OWNER_DATABASE_URL);
  });
});
