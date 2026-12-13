import { beforeAll, describe, expect, it } from "vitest";
import { callTool, callToolEliciting, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";

// Step 21: Stockroom Inventory's tools end to end, through /mcp with real
// tokens: staff and manager roles, stock from the ledger, purchase orders,
// and the confirmation before a negative adjustment or a cancellation.

let manager: Connection; // admin of company A = manager
let staff: Connection; // member of company A = staff

/** Stock on hand of one SKU, summed from the ledger by the owner. */
const onHand = (orgId: string, sku: string) =>
  asOwnerFor(orgId, async (q) =>
    Number(
      (
        await q(
          `SELECT COALESCE(sum(m.quantity), 0)::int AS n FROM inventory.stock_movements m
             JOIN inventory.products p ON p.org_id = m.org_id AND p.product_id = m.product_id
            WHERE m.org_id = $1 AND p.sku = $2`,
          [orgId, sku],
        )
      )[0].n,
    ),
  );

const supplierId = async (who: Connection, name: string) =>
  ((await callTool(who, "list_suppliers")).result.structuredContent.rows as Array<{ name: string; supplier_id: number }>).find((s) => s.name === name)!.supplier_id;

beforeAll(async () => {
  manager = await connectNewUser("Inventory Manager");
  await seedCompany(manager.orgId, "a");
  staff = await connectNewUser("Inventory Staff", { joinOrgId: manager.orgId, role: "member" });
});

describe("tools/list", () => {
  it("lists exactly the inventory tools, each with annotations", async () => {
    const tools = (await rpc(staff, "tools/list")).result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>;
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "approve_purchase_order",
        "cancel_purchase_order",
        "create_purchase_order",
        "get_inventory_kpis",
        "get_purchase_order",
        "get_stock_levels",
        "list_products",
        "list_purchase_orders",
        "list_suppliers",
        "open_reorder_form",
        "record_stock_adjustment",
        "whoami",
      ].sort(),
    );
    for (const t of tools) expect(t.annotations, t.name).toBeDefined();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
    expect(byName.cancel_purchase_order!.destructiveHint).toBe(true);
    expect(byName.get_stock_levels!.readOnlyHint).toBe(true);
  });
});

describe("reading stock", () => {
  it("computes stock on hand from the ledger and marks low stock", async () => {
    const { rows, counts } = (await callTool(staff, "get_stock_levels", { low_only: true })).result.structuredContent;
    // Seed A: CBL-25-RED 60 in, 45 sold = 15 on hand, reorder at 20.
    const red = rows.find((r: { sku: string }) => r.sku === "CBL-25-RED");
    expect(red).toMatchObject({ on_hand: 15, reorder_level: 20, status: "low" });
    expect(counts.low).toBeGreaterThan(0);
    expect(rows.every((r: { status: string }) => r.status !== "ok")).toBe(true);
  });

  it("shows the KPI dashboard numbers, computed in Postgres", async () => {
    const { kpis, reorder_now } = (await callTool(staff, "get_inventory_kpis")).result.structuredContent;
    expect(kpis.products).toBe(10);
    expect(kpis.low_stock).toBeGreaterThan(0);
    expect(Number(kpis.stock_value)).toBeGreaterThan(0);
    expect(reorder_now.length).toBeGreaterThan(0);
  });

  it("groups the reorder form by supplier with each product's reorder quantity", async () => {
    const { suppliers } = (await callTool(staff, "open_reorder_form")).result.structuredContent;
    const cables = suppliers.find((s: { supplier: string }) => s.supplier === "Pak Cables Ltd");
    expect(cables.lines.find((l: { sku: string }) => l.sku === "CBL-25-RED").suggested_qty).toBe(40);
  });
});

describe("purchase orders: staff draft, a manager approves", () => {
  let poId: number;

  it("lets staff create a draft with costs copied from the product", async () => {
    const id = await supplierId(staff, "Pak Cables Ltd");
    const result = (await callTool(staff, "create_purchase_order", { supplier_id: id, lines: [{ sku: "cbl-25-red", quantity: 40 }], notes: "Restock reds" })).result;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.order).toMatchObject({ status: "draft", total: "580000.00" });
    expect(result.structuredContent.viewer_role).toBe("staff");
    poId = result.structuredContent.order.po_id;
  });

  it("refuses a product from another supplier, recoverably", async () => {
    const id = await supplierId(staff, "Pak Cables Ltd");
    expect(errorText(await callTool(staff, "create_purchase_order", { supplier_id: id, lines: [{ sku: "MCB-16A", quantity: 1 }] }))).toMatch(/not supplied by Pak Cables Ltd/);
  });

  it("refuses approval by staff, on the server", async () => {
    expect(errorText(await callTool(staff, "approve_purchase_order", { po_id: poId }))).toMatch(/Only a manager may approve/);
  });

  it("lets a manager approve, and a second approval changes nothing", async () => {
    const first = (await callTool(manager, "approve_purchase_order", { po_id: poId })).result.structuredContent;
    expect(first.order.status).toBe("approved");
    const again = (await callTool(manager, "approve_purchase_order", { po_id: poId })).result.structuredContent;
    expect(again.message).toMatch(/already approved/);
  });

  it("cancels only after confirmation (two-call fallback), and refuses the same code twice", async () => {
    expect(errorText(await callTool(staff, "cancel_purchase_order", { po_id: poId }))).toMatch(/Only a manager may cancel/);
    const first = (await callTool(manager, "cancel_purchase_order", { po_id: poId })).result.structuredContent;
    expect(first.status).toBe("confirmation_needed");
    const code = first.confirmation_code;
    const second = (await callTool(manager, "cancel_purchase_order", { po_id: poId, confirmation_code: code })).result.structuredContent;
    expect(second.order.status).toBe("cancelled");
    // Status changed, so the same code is bound to a version that no longer exists.
    const replay = (await callTool(manager, "cancel_purchase_order", { po_id: poId, confirmation_code: code })).result.structuredContent;
    expect(replay.message).toMatch(/already cancelled/);
  });

  it("asks with a form when the client can show one, and a 'no' changes nothing", async () => {
    const id = await supplierId(manager, "Fast Electric Traders");
    const po = (await callTool(manager, "create_purchase_order", { supplier_id: id, lines: [{ sku: "DB-8WAY", quantity: 5 }] })).result.structuredContent.order.po_id;
    const ask = (await callToolEliciting(manager, "cancel_purchase_order", { po_id: po })).result;
    expect(ask.resultType).toBe("input_required");
    const no = (
      await callToolEliciting(manager, "cancel_purchase_order", { po_id: po }, { requestState: ask.requestState, inputResponses: { confirm: { action: "decline" } } })
    ).result.structuredContent;
    expect(no.status).toBe("cancelled");
    expect((await callTool(manager, "get_purchase_order", { po_id: po })).result.structuredContent.order.status).toBe("draft");
  });
});

describe("stock adjustments", () => {
  it("records a positive adjustment straight away", async () => {
    const before = await onHand(staff.orgId, "SW-1G-WHT");
    const r = (await callTool(staff, "record_stock_adjustment", { sku: "SW-1G-WHT", quantity: 2, reason: "found in back room" })).result.structuredContent;
    expect(r).toMatchObject({ status: "ok", on_hand_before: before, on_hand_after: before + 2 });
    expect(await onHand(staff.orgId, "SW-1G-WHT")).toBe(before + 2);
  });

  it("asks before a negative adjustment, applies it once, and refuses a replay", async () => {
    const args = { sku: "LED-TUBE-4", quantity: -3, reason: "damaged in transit" };
    const before = await onHand(staff.orgId, "LED-TUBE-4");
    const first = (await callTool(staff, "record_stock_adjustment", args)).result.structuredContent;
    expect(first.status).toBe("confirmation_needed");
    expect(await onHand(staff.orgId, "LED-TUBE-4")).toBe(before);
    const ok = (await callTool(staff, "record_stock_adjustment", { ...args, confirmation_code: first.confirmation_code })).result.structuredContent;
    expect(ok.on_hand_after).toBe(before - 3);
    expect(errorText(await callTool(staff, "record_stock_adjustment", { ...args, confirmation_code: first.confirmation_code }))).toMatch(/expired, was already used/);
    expect(await onHand(staff.orgId, "LED-TUBE-4")).toBe(before - 3);
  });

  it("refuses a code given for different arguments or another user", async () => {
    const first = (await callTool(staff, "record_stock_adjustment", { sku: "MCB-16A", quantity: -1, reason: "count correction" })).result.structuredContent;
    expect(errorText(await callTool(staff, "record_stock_adjustment", { sku: "MCB-16A", quantity: -10, reason: "count correction", confirmation_code: first.confirmation_code }))).toMatch(/expired/);
    expect(errorText(await callTool(manager, "record_stock_adjustment", { sku: "MCB-16A", quantity: -1, reason: "count correction", confirmation_code: first.confirmation_code }))).toMatch(/expired/);
  });

  it("refuses to take stock below zero, and a zero or reasonless adjustment", async () => {
    expect(errorText(await callTool(staff, "record_stock_adjustment", { sku: "CBL-40-RED", quantity: -100000, reason: "count correction" }))).toMatch(/below zero/);
    expect(errorText(await callTool(staff, "record_stock_adjustment", { sku: "CBL-40-RED", quantity: 0, reason: "count correction" }))).toMatch(/can't be 0/);
    expect(errorText(await callTool(staff, "record_stock_adjustment", { sku: "CBL-40-RED", quantity: 1, reason: "" }))).toMatch(/reason/);
  });
});
