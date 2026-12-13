import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { callTool, errorText, mcpClient, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";
import { onShared } from "./helpers/tenants";

// Step 21: company A never sees company B's rows, through EVERY new table and
// EVERY inventory tool, resource and skill. A (electrical, dataset a) and B
// (grocery, dataset b) hold different products, so any leak shows as one of
// B's SKUs or suppliers in A's answers.

let a: Connection;
let b: Connection;
let bPo: number; // one of B's purchase orders
let bSupplier: number; // one of B's suppliers

const B_MARKERS = ["RICE-SELLA-25", "OIL-5L", "Mehran Rice Mills", "Indus Edible Oils", "Karachi Spice House"];
const A_MARKERS = ["CBL-25-RED", "MCB-16A", "Pak Cables Ltd"];

const TABLES = ["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "reorder_playbook"];

beforeAll(async () => {
  [a, b] = await Promise.all([connectNewUser("Cross Tenant A"), connectNewUser("Cross Tenant B")]);
  await Promise.all([seedCompany(a.orgId, "a"), seedCompany(b.orgId, "b")]);
  await asOwnerFor(b.orgId, async (q) => {
    bPo = Number((await q("SELECT min(po_id) AS id FROM inventory.purchase_orders WHERE org_id = $1", [b.orgId]))[0].id);
    bSupplier = Number((await q("SELECT min(supplier_id) AS id FROM inventory.suppliers WHERE org_id = $1", [b.orgId]))[0].id);
  });
});

/** Fails if any of company B's markers appears in what company A got. */
function noLeak(answer: unknown) {
  const text = JSON.stringify(answer);
  for (const m of B_MARKERS) expect(text, `leaked ${m}`).not.toContain(m);
}

describe("every new table, through forTenant as the connector role", () => {
  it.each(TABLES)("inventory.%s shows company A only its own rows, even with no WHERE clause", async (table) => {
    const rows = await forTenant(onShared(a), (db) => db.query<{ org_id: string }>(`SELECT org_id FROM inventory.${table}`), { readOnly: true });
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([a.orgId]));
  });

  it("refuses company A writing a row for company B (WITH CHECK)", async () => {
    await expect(
      forTenant(onShared(a), (db) =>
        db.query("INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, reason, created_by) VALUES ($1, 1, 'adjustment', 1, 'x', 'x')", [b.orgId]),
      ),
    ).rejects.toThrow();
  });
});

describe("every inventory tool", () => {
  it.each([
    ["list_products", {}],
    ["get_stock_levels", {}],
    ["get_stock_levels", { low_only: true }],
    ["list_suppliers", {}],
    ["open_reorder_form", {}],
    ["list_purchase_orders", {}],
    ["get_inventory_kpis", {}],
    ["whoami", {}],
  ] as const)("%s %j returns only company A's data", async (tool, args) => {
    const answer = await callTool(a, tool, args);
    expect(answer.result.isError, JSON.stringify(answer)).toBeFalsy();
    noLeak(answer);
  });

  it("company A's searches for B's products find nothing", async () => {
    const answer = await callTool(a, "list_products", { search: "RICE" });
    expect(answer.result.structuredContent.rows).toEqual([]);
  });

  it("company B's purchase order looks missing to company A (read, approve, cancel)", async () => {
    for (const tool of ["get_purchase_order", "approve_purchase_order", "cancel_purchase_order"]) {
      const answer = await callTool(a, tool, { po_id: bPo });
      expect(errorText(answer), tool).toMatch(/no purchase order/);
      noLeak(answer);
    }
  });

  it("company B's supplier and products can't be ordered by company A", async () => {
    expect(errorText(await callTool(a, "create_purchase_order", { supplier_id: bSupplier, lines: [{ sku: "CBL-25-RED", quantity: 1 }] }))).toMatch(/no supplier/);
    const own = (await callTool(a, "list_suppliers")).result.structuredContent.rows[0].supplier_id;
    expect(errorText(await callTool(a, "create_purchase_order", { supplier_id: own, lines: [{ sku: "RICE-SELLA-25", quantity: 1 }] }))).toMatch(/Unknown product/);
  });

  it("company B's product can't be adjusted by company A, and B's stock is unchanged", async () => {
    const before = await asOwnerFor(b.orgId, async (q) => (await q("SELECT count(*)::int AS n FROM inventory.stock_movements WHERE org_id = $1", [b.orgId]))[0].n);
    expect(errorText(await callTool(a, "record_stock_adjustment", { sku: "OIL-5L", quantity: 5, reason: "count correction" }))).toMatch(/Unknown product/);
    const after = await asOwnerFor(b.orgId, async (q) => (await q("SELECT count(*)::int AS n FROM inventory.stock_movements WHERE org_id = $1", [b.orgId]))[0].n);
    expect(after).toBe(before);
  });

  it("company B sees its own data and none of company A's", async () => {
    const text = JSON.stringify(await callTool(b, "get_stock_levels", {}));
    expect(text).toContain("RICE-SELLA-25");
    for (const m of A_MARKERS) expect(text).not.toContain(m);
  });
});

describe("resources and skills", () => {
  it("serves each company only its own supplier terms and catalog, privately cached", async () => {
    const client = await mcpClient(a);
    try {
      for (const uri of ["inventory://suppliers/terms", "inventory://products/catalog"]) {
        const read = await client.readResource({ uri });
        noLeak(read);
        expect(JSON.stringify(read)).toMatch(/Pak Cables Ltd|CBL-25-RED/);
      }
    } finally {
      await client.close();
    }
  });

  it("serves the reorder-playbook skill only to its own company", async () => {
    const client = await mcpClient(a);
    try {
      const read = await client.readResource({ uri: "skill://stockroom/reorder-playbook/SKILL.md" });
      const text = JSON.stringify(read);
      expect(text).toContain("PKR 50,000 minimum");
      expect(text).not.toContain("full-truck discount");
    } finally {
      await client.close();
    }
  });
});
