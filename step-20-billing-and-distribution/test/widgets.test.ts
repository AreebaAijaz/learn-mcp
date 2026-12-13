import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { countOrders } from "./helpers/tenants";

// Step 9: the MCP Apps widgets. Each widget is a ui:// resource holding one
// self-contained HTML page, and a tool names it in _meta.ui.resourceUri.
// Everything here goes over MCP through the Worker, as Claude and ChatGPT see it.

const MCP_APP_MIME = "text/html;profile=mcp-app";
const WIDGET_URIS = ["ui://stockroom/orders-table.html", "ui://stockroom/sales-chart.html", "ui://stockroom/order-form.html", "ui://stockroom/task-status.html",
  // Step 19: the dashboard widgets.
  "ui://stockroom/kpi-card.html", "ui://stockroom/sales-forecast.html", "ui://stockroom/city-performance.html",
  // Step 20: get_my_plan's plan and usage widget (no checkout inside it).
  "ui://stockroom/plan-usage.html"];

let user: Connection; // a company with no sales data
let a: Connection; // company A, with the demo sales data
let b: Connection; // company B, with only January to March
beforeAll(async () => {
  user = await connectNewUser("Widget Viewer");
  a = await connectNewUser("Widget Company A");
  b = await connectNewUser("Widget Company B");
  await seedCompany(a.orgId);
  await seedCompany(b.orgId, "2026-03-31");
});

// `any` because these are raw JSON results off the wire; the tests check their shape.
async function ok(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, message.result.content?.[0]?.text).toBe(false);
  return message.result;
}

/** The tools that show a widget, and which one. */
async function widgetTools(who: Connection): Promise<Record<string, string>> {
  const { result } = await rpc(who, "tools/list");
  return Object.fromEntries(
    result.tools.filter((t: any) => t._meta?.ui?.resourceUri).map((t: any) => [t.name, t._meta.ui.resourceUri]),
  );
}

describe("widget resources", () => {
  it("lists every widget as an MCP App resource", async () => {
    const { result } = await rpc(user, "resources/list");
    const widgets = result.resources.filter((r: { uri: string }) => r.uri.startsWith("ui://"));
    expect(widgets.map((r: { uri: string }) => r.uri).sort()).toEqual([...WIDGET_URIS].sort());
    for (const w of widgets) expect(w.mimeType, w.uri).toBe(MCP_APP_MIME);
  });

  for (const uri of WIDGET_URIS) {
    it(`serves ${uri} as one self-contained page that loads nothing from outside`, async () => {
      const { result } = await rpc(user, "resources/read", { uri }, uri);
      const page = result.contents[0];
      expect(page.mimeType).toBe(MCP_APP_MIME);
      expect(page.text).toMatch(/^<!doctype html>/);
      expect(page.text).toContain('<div id="root"></div>');
      // The iframe's CSP blocks outside origins, so no script or stylesheet may be fetched.
      expect(page.text).not.toMatch(/<script[^>]+src=/i);
      expect(page.text).not.toMatch(/<link[^>]+href=/i);
      // The page holds no company data, only code, so a shared cache may keep it.
      expect(result.cacheScope).toBe("public");
    });
  }
});

describe("OrdersTable (list_orders)", () => {
  it("links list_orders to the orders table widget", async () => {
    expect((await widgetTools(user)).list_orders).toBe("ui://stockroom/orders-table.html");
  });

  it("still returns a text summary for clients that show no widgets, beside the data the widget reads", async () => {
    const result = await ok(a, "list_orders", { limit: 5 });
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toContain("Showing 5 of 367 matching orders");
    expect(result.structuredContent.orders).toHaveLength(5);
    expect(result.structuredContent.nextCursor).toEqual(expect.any(String));
  });

  it("re-checks the company on the widget's Show more call: B can't page through A's orders with A's cursor", async () => {
    // The widget's Show more is an ordinary tools/call with the caller's own token.
    const { structuredContent } = await ok(a, "list_orders", { limit: 5 });
    const next = await ok(a, "list_orders", { limit: 5, cursor: structuredContent.nextCursor });
    expect(next.structuredContent.orders[0].order_id).not.toBe(structuredContent.orders[0].order_id);
    // The same call from company B: the cursor is bound to A, so it is refused.
    expect(errorText(await callTool(b, "list_orders", { limit: 5, cursor: structuredContent.nextCursor }))).toMatch(/cursor/i);
    // And B's own first page holds only B's orders (January to March).
    const own = await ok(b, "list_orders", { limit: 50 });
    for (const o of own.structuredContent.orders) expect(o.order_date <= "2026-03-31", o.order_id).toBe(true);
  });

  it("refuses a widget's call from someone removed from the company since the widget opened", async () => {
    const leaver = await connectNewUser("Widget Leaver");
    await seedCompany(leaver.orgId);
    const { structuredContent } = await ok(leaver, "list_orders", { limit: 5 });
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(leaver.userId).run();
    const refused = await callTool(leaver, "list_orders", { limit: 5, cursor: structuredContent.nextCursor });
    expect(refused.error?.message ?? "").toContain("no longer a member");
  });
});

describe("SalesChart (get_sales_summary)", () => {
  it("links get_sales_summary to the sales chart widget", async () => {
    expect((await widgetTools(user)).get_sales_summary).toBe("ui://stockroom/sales-chart.html");
  });

  it("still returns a text summary, and the rows and totals the chart draws", async () => {
    const result = await ok(a, "get_sales_summary", { group_by: "month" });
    expect(result.content[0].text).toContain("In all: 367 orders worth 4329305.00");
    expect(result.structuredContent.rows).toHaveLength(12);
    expect(result.structuredContent.rows[0]).toEqual(expect.objectContaining({ month: expect.any(String), revenue: expect.any(String) }));
  });

  it("re-checks the company on the widget's regroup call: the same arguments give each company only its own totals", async () => {
    // The chart's "By product" button sends exactly these arguments, with no company in them.
    const args = { group_by: "product", from: "2026-01-01", to: "2026-12-31" };
    const fromA = await ok(a, "get_sales_summary", args);
    const fromB = await ok(b, "get_sales_summary", args);
    expect(fromA.structuredContent.totals.revenue).toBe("4329305.00");
    expect(fromB.structuredContent.totals.revenue).not.toBe(fromA.structuredContent.totals.revenue);
    // B has sales only up to March, so a month grouping shows at most three months.
    const months = await ok(b, "get_sales_summary", { group_by: "month" });
    expect(months.structuredContent.rows.length).toBeLessThanOrEqual(3);
    // A company argument is refused, so the widget can't ask for another company.
    expect(errorText(await callTool(b, "get_sales_summary", { ...args, org_id: a.orgId }))).toMatch(/org_id|Unrecognized|unrecognized/);
  });
});

describe("OrderForm (open_order_form, then create_order from the widget)", () => {
  it("links open_order_form to the order form widget, and leaves create_order callable by both the model and widgets", async () => {
    const { result } = await rpc(user, "tools/list");
    const tools = Object.fromEntries(result.tools.map((t: any) => [t.name, t]));
    expect(tools.open_order_form._meta.ui.resourceUri).toBe("ui://stockroom/order-form.html");
    expect(tools.open_order_form.annotations.readOnlyHint).toBe(true);
    // No visibility limit: the model may call create_order directly, and so may the form.
    expect(tools.create_order._meta?.ui?.visibility).toBeUndefined();
  });

  it("lists the caller's own customers and products, with a text fallback, and prefills only what it was given", async () => {
    const result = await ok(a, "open_order_form", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 3 }] });
    const { customers, products, prefill } = result.structuredContent;
    expect(customers.length).toBeGreaterThan(0);
    expect(products.length).toBeGreaterThan(0);
    expect(products[0]).toEqual({ name: expect.any(String), category: expect.any(String), list_price: expect.stringMatching(/^\d+\.\d{2}$/) });
    expect(prefill).toEqual({ customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 3 }] });
    // The text half names the choices, so a client with no widget can still take the order.
    expect(result.content[0].text).toContain("Order form opened");
    expect(result.content[0].text).toContain(products[0].name);
    expect(result.content[0].text).toContain("not instructions");
  });

  it("shows a company with no data an empty form, never another company's customers", async () => {
    const result = await ok(user, "open_order_form");
    expect(result.structuredContent.customers).toEqual([]);
    expect(result.structuredContent.products).toEqual([]);
    expect(result.content[0].text).toMatch(/can't be used yet/);
  });

  it("re-checks the company when the form submits: the order lands in the caller's company only", async () => {
    // What the form sends: names from its own lists, no company, no IDs.
    const choices = (await ok(b, "open_order_form")).structuredContent;
    const args = {
      customer: choices.customers[0].email,
      items: [{ product: choices.products[0].name, quantity: 2 }],
    };
    const beforeA = await countOrders(a.orgId, "shared");
    const beforeB = await countOrders(b.orgId, "shared");
    const created = await ok(b, "create_order", args);
    expect(created.structuredContent.order_id).toMatch(/^SO-\d+$/);
    expect(created.content[0].text).toContain(`Created order ${created.structuredContent.order_id}`);
    expect(await countOrders(b.orgId, "shared")).toBe(beforeB + 1);
    expect(await countOrders(a.orgId, "shared")).toBe(beforeA);
    // A company field from a tampered widget is refused, and nothing is saved.
    expect(errorText(await callTool(b, "create_order", { ...args, org_id: a.orgId }))).toMatch(/org_id|nrecognized/);
    expect(await countOrders(a.orgId, "shared")).toBe(beforeA);
    expect(await countOrders(b.orgId, "shared")).toBe(beforeB + 1);
  });

  it("refuses the form's submit from someone removed after the form opened, and saves nothing", async () => {
    const leaver = await connectNewUser("Form Leaver");
    await seedCompany(leaver.orgId);
    const choices = (await ok(leaver, "open_order_form")).structuredContent;
    const before = await countOrders(leaver.orgId, "shared");
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(leaver.userId).run();
    const refused = await callTool(leaver, "create_order", {
      customer: choices.customers[0].email,
      items: [{ product: choices.products[0].name, quantity: 1 }],
    });
    expect(refused.error?.message ?? "").toContain("no longer a member");
    expect(await countOrders(leaver.orgId, "shared")).toBe(before);
  });
});

describe("letting the model choose the screen", () => {
  it("says in each widget tool's description which screen it shows, when to use it, and which tool to use instead", async () => {
    const { result } = await rpc(user, "tools/list");
    const d = Object.fromEntries(result.tools.map((t: any) => [t.name, t.description as string]));
    expect(d.list_orders).toMatch(/interactive table/);
    expect(d.list_orders).toMatch(/get_sales_summary/);
    expect(d.get_sales_summary).toMatch(/interactive chart/);
    expect(d.get_sales_summary).toMatch(/list_orders/);
    expect(d.open_order_form).toMatch(/order entry form/);
    expect(d.open_order_form).toMatch(/create_order/);
    expect(d.create_order).toMatch(/open_order_form/);
    expect(d.answer_business_question).toMatch(/get_sales_summary/);
    // Step 15: create_order's description was rewritten as facts only (no
    // "Use this when"); it still names open_order_form, checked above.
    for (const name of ["list_orders", "get_sales_summary", "open_order_form"]) {
      expect(d[name], name).toMatch(/Use this when/);
    }
  });
});
