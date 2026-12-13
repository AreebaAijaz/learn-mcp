import { beforeAll, describe, expect, it } from "vitest";
import { callTool, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";

// Step 19: the dashboard's three new read-only tools (get_kpi_summary,
// get_sales_forecast, get_city_performance) and their widgets, over MCP
// through the Worker, as Claude and ChatGPT call them. Run on its own with
// `npm run test:dashboard`.

const NEW_TOOLS = {
  get_kpi_summary: "ui://stockroom/kpi-card.html",
  get_sales_forecast: "ui://stockroom/sales-forecast.html",
  get_city_performance: "ui://stockroom/city-performance.html",
} as const;

// A city name that is page code: it must come back as plain data, untouched,
// for the widget to render as text, and never reach another company.
const XSS_CITY = `<img src=x onerror="alert('city')">`;

let a: Connection; // company A, with the full demo sales data
let b: Connection; // company B, with only January to March 2026
let empty: Connection; // a company with no sales at all
beforeAll(async () => {
  a = await connectNewUser("Dashboard Company A");
  b = await connectNewUser("Dashboard Company B");
  empty = await connectNewUser("Dashboard Empty");
  await seedCompany(a.orgId);
  await seedCompany(b.orgId, "2026-03-31");
  // Plant the page-code city on one of A's customers, as the owner.
  await asOwnerFor(a.orgId, (q) =>
    q("UPDATE customers SET city = $2 WHERE org_id = $1 AND customer_id = (SELECT min(customer_id) FROM customers WHERE org_id = $1)", [a.orgId, XSS_CITY]),
  );
});

// `any` because these are raw JSON results off the wire; the tests check their shape.
async function ok(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, message.result.content?.[0]?.text).toBe(false);
  return message.result;
}

const kpi = (result: any, key: string) => result.structuredContent.kpis.find((k: { key: string }) => k.key === key);

describe("tools/list", () => {
  let tools: Record<string, any>;
  beforeAll(async () => {
    const { result } = await rpc(a, "tools/list");
    tools = Object.fromEntries(result.tools.map((t: { name: string }) => [t.name, t]));
  });

  for (const [name, uri] of Object.entries(NEW_TOOLS)) {
    it(`${name} is read-only, linked to its widget, and takes no company or user`, () => {
      const tool = tools[name];
      expect(tool, name).toBeDefined();
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      expect(tool._meta.ui.resourceUri).toBe(uri);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(tool.inputSchema.properties ?? {}).join(",")).not.toMatch(/org|company|user|tenant/i);
      expect(tool.outputSchema).toBeDefined();
    });
  }

  it("lists the dashboard widgets as MCP App resources", async () => {
    const { result } = await rpc(a, "resources/list");
    const uris = result.resources.map((r: { uri: string }) => r.uri);
    for (const uri of Object.values(NEW_TOOLS)) expect(uris).toContain(uri);
  });
});

describe("get_kpi_summary", () => {
  it("defaults to the latest month with sales, compared with the month before", async () => {
    const result = await ok(a, "get_kpi_summary");
    const s = result.structuredContent;
    expect(s.period.from).toMatch(/^\d{4}-\d{2}-01$/);
    expect(s.compare).not.toBeNull();
    expect(s.kpis.map((k: { key: string }) => k.key)).toEqual(["revenue", "orders", "average_order", "customers", "units"]);
    expect(result.content[0].text).toContain(`Headline numbers for ${s.period.label}`);
  });

  it("agrees with get_sales_summary's total for the same range", async () => {
    const range = { from: "2026-01-01", to: "2026-03-31" };
    const k = await ok(a, "get_kpi_summary", range);
    const summary = await ok(a, "get_sales_summary", { group_by: "month", ...range });
    expect(kpi(k, "revenue").value).toBe(summary.structuredContent.totals.revenue);
    expect(Number(kpi(k, "orders").value)).toBe(summary.structuredContent.totals.orders);
    expect(k.structuredContent.period.label).toBe("Q1 2026");
    expect(k.structuredContent.compare).toMatchObject({ from: "2025-10-01", to: "2025-12-31" });
  });

  it("compares one month with another (month vs month)", async () => {
    const r = await ok(a, "get_kpi_summary", { from: "2026-03-01", to: "2026-03-31", compare_from: "2026-01-01", compare_to: "2026-01-31" });
    expect(r.structuredContent.compare.label).toBe("January 2026");
    const jan = await ok(a, "get_kpi_summary", { from: "2026-01-01", to: "2026-01-31", compare: false });
    expect(kpi(r, "revenue").previous).toBe(kpi(jan, "revenue").value);
    expect(jan.structuredContent.compare).toBeNull();
  });

  it("refuses half a comparison range, and a company argument", async () => {
    expect(errorText(await callTool(a, "get_kpi_summary", { compare_from: "2026-01-01" }))).toMatch(/compare_from and compare_to together/);
    expect(errorText(await callTool(a, "get_kpi_summary", { org_id: b.orgId }))).toMatch(/org_id|nrecognized/);
  });

  it("says plainly when a company has no sales", async () => {
    expect(errorText(await callTool(empty, "get_kpi_summary"))).toMatch(/no sales data yet/);
  });
});

describe("get_sales_forecast", () => {
  it("forecasts the months right after the latest month with sales, and says how", async () => {
    const f = (await ok(a, "get_sales_forecast", { months_ahead: 3, basis_months: 6 })).structuredContent;
    expect(f.history.length).toBeLessThanOrEqual(6);
    expect(f.forecast).toHaveLength(3);
    const last = f.history.at(-1).month;
    const [y, m] = last.split("-").map(Number);
    const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
    expect(f.forecast[0].month).toBe(next);
    expect(f.next_month).toEqual(f.forecast[0]);
    for (const p of f.forecast) expect(Number(p.revenue)).toBeGreaterThanOrEqual(0);
    expect(f.method).toMatch(/estimate/i);
  });

  it("refuses an out-of-range horizon", async () => {
    expect(errorText(await callTool(a, "get_sales_forecast", { months_ahead: 24 }))).toMatch(/months_ahead|6/);
  });
});

describe("get_city_performance", () => {
  it("lists cities weakest first, with shares of the whole company's revenue", async () => {
    const c = (await ok(a, "get_city_performance", { limit: 50 })).structuredContent;
    expect(c.order).toBe("lowest_first");
    const revenues = c.cities.map((x: { revenue: string }) => Number(x.revenue));
    expect(revenues).toEqual([...revenues].sort((p, q) => p - q));
    expect(c.cities).toHaveLength(c.total_cities);
    const share = c.cities.reduce((sum: number, x: { share_pct: number }) => sum + x.share_pct, 0);
    expect(Math.abs(share - 100)).toBeLessThan(1);
    const all = await ok(a, "get_sales_summary", { group_by: "month" });
    expect(c.total_revenue).toBe(all.structuredContent.totals.revenue);
  });

  it("returns a page-code city name as plain data, labelled as data in the text", async () => {
    const result = await ok(a, "get_city_performance", { order: "highest_first", limit: 50 });
    expect(result.structuredContent.cities.map((x: { city: string }) => x.city)).toContain(XSS_CITY);
    // The text marks business data as data, not instructions (src/text.ts).
    expect(result.content[0].text).toMatch(/data/i);
  });
});

describe("tenant isolation: another company's data never appears", () => {
  it("B's KPI cards for A's months show nothing of A's", async () => {
    const latestA = (await ok(a, "get_kpi_summary")).structuredContent.period;
    expect(latestA.from > "2026-03-31").toBe(true); // A has sales after B's last day
    const asB = await ok(b, "get_kpi_summary", { from: latestA.from, to: latestA.to });
    expect(kpi(asB, "revenue").value).toBe("0.00");
    expect(kpi(asB, "orders").value).toBe("0");
  });

  it("B's default KPI month is B's own latest month, not A's", async () => {
    const asB = (await ok(b, "get_kpi_summary")).structuredContent.period;
    expect(asB.from).toBe("2026-03-01");
  });

  it("B's forecast is built from B's months only", async () => {
    const f = (await ok(b, "get_sales_forecast")).structuredContent;
    expect(f.history.at(-1).month).toBe("2026-03");
    expect(f.forecast[0].month).toBe("2026-04");
  });

  it("B's city table never shows A's planted city, and its totals are B's", async () => {
    const asB = await ok(b, "get_city_performance", { limit: 50 });
    expect(JSON.stringify(asB)).not.toContain("onerror");
    const bAll = await ok(b, "get_sales_summary", { group_by: "month" });
    expect(asB.structuredContent.total_revenue).toBe(bAll.structuredContent.totals.revenue);
    const aAll = await ok(a, "get_sales_summary", { group_by: "month" });
    expect(asB.structuredContent.total_revenue).not.toBe(aAll.structuredContent.totals.revenue);
  });

  it("an empty company sees no one's cities or forecast", async () => {
    const c = (await ok(empty, "get_city_performance")).structuredContent;
    expect(c.cities).toEqual([]);
    expect(errorText(await callTool(empty, "get_sales_forecast"))).toMatch(/no sales data yet/);
  });
});
