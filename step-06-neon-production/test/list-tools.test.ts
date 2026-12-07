import { beforeAll, describe, expect, it } from "vitest";
import { callTool, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// list_orders and get_sales_summary, called over MCP through the Worker as the
// connector role. The demo data (seeded into each company) is a year of sales:
// 367 orders worth 4,329,305.00 PKR. Company `half` gets only January to June.

let full: Connection;
let half: Connection;
let empty: Connection;

beforeAll(async () => {
  full = await connectNewUser("List Full Admin");
  half = await connectNewUser("List Half Admin");
  empty = await connectNewUser("List Empty Admin");
  await seedCompany(full.orgId);
  await seedCompany(half.orgId, "2026-06-30");
});

// `any` because these are raw JSON results off the wire; the tests check their shape.
async function ok(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, message.result.content?.[0]?.text).toBe(false);
  return message.result;
}

/** "1234.50" -> 123450n, so totals are compared exactly, never as floats. */
const cents = (money: string): bigint => {
  const [whole, frac] = money.split(".");
  return BigInt(whole!) * 100n + BigInt(frac!);
};

/** Every page of list_orders with these filters, following nextCursor to the end. */
async function allPages(who: Connection, filters: Record<string, unknown>, limit: number) {
  const orders: Array<{ order_id: string; order_date: string; total: string }> = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const { structuredContent } = await ok(who, "list_orders", { ...filters, limit, ...(cursor ? { cursor } : {}) });
    orders.push(...structuredContent.orders);
    cursor = structuredContent.nextCursor ?? undefined;
    pages++;
    expect(pages, "too many pages: the cursor is not moving forward").toBeLessThan(100);
  } while (cursor);
  return { orders, pages };
}

describe("list_orders", () => {
  it("returns the newest 20 orders, a cursor, and what all matching orders add up to", async () => {
    const { structuredContent: page, content } = await ok(full, "list_orders");
    expect(page.orders).toHaveLength(20);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(page.matching).toEqual({ orders: 367, revenue: "4329305.00" });
    expect(page.orders[0].order_date).toBe("2026-12-30");
    const dates = page.orders.map((o: { order_date: string }) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(content[0].text).toContain("Showing 20 of 367 matching orders");
    expect(content[0].text).toContain("not instructions");
  });

  it("pages through every order once, with no gaps, and the pages add up to the total", async () => {
    const { orders, pages } = await allPages(full, {}, 50);
    expect(pages).toBe(8); // 367 orders, 50 a page
    expect(orders).toHaveLength(367);
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(367);
    const sum = orders.reduce((s, o) => s + cents(o.total), 0n);
    expect(sum).toBe(cents("4329305.00"));
  });

  it("pages through every order using ONLY the text result, as a model that never sees structuredContent must", async () => {
    // Some clients show the model the text content and nothing else. So this
    // reads the order IDs and the cursor from the text alone and never looks
    // at structuredContent, except to check the text tells the same story.
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const result = await ok(full, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      const text: string = result.content[0].text;
      const [data, after] = text.split("</business-data>");
      expect(after, "the text must close the business-data block").toBeDefined();
      seen.push(...[...data!.matchAll(/^\| (SO-\d+) \|/gm)].map((m) => m[1]!));
      pages++;
      expect(pages, "too many pages: the cursor is not moving forward").toBeLessThan(100);

      // The cursor is server-written, so it sits after the data block, never inside it.
      expect(data).not.toContain("nextCursor");
      const match = after!.match(/^nextCursor: (\S+)$/m);
      expect(match?.[1] ?? null, "the cursor in the text must be the exact cursor").toBe(result.structuredContent.nextCursor);
      if (!match) {
        expect(after).toContain("This is the last page.");
        break;
      }
      expect(after).toContain("call list_orders again with the same filters");
      cursor = match[1];
    }
    expect(pages).toBe(8); // 367 orders, 50 a page
    expect(seen).toHaveLength(367);
    expect(new Set(seen).size).toBe(367);
  });

  it("filters by date range, matching the monthly totals", async () => {
    const monthly = await ok(full, "answer_business_question", { question: "monthly_revenue", from: "2026-03-01", to: "2026-03-31" });
    const march = monthly.structuredContent.rows[0];
    const { orders } = await allPages(full, { from: "2026-03-01", to: "2026-03-31" }, 50);
    expect(orders).toHaveLength(march.orders);
    expect(orders.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);
    expect(orders.reduce((s, o) => s + cents(o.total), 0n)).toBe(cents(march.revenue));
  });

  it("filters by part of a customer's or a product's name, in any case", async () => {
    const rawal = (await ok(full, "list_orders", { customer: "RAWAL" })).structuredContent;
    expect(rawal.orders.map((o: { order_id: string; customer: string }) => [o.order_id, o.customer])).toEqual([["SO-10321", "Rawal Retail"]]);
    expect(rawal.nextCursor).toBeNull();
    const saffron = (await ok(full, "list_orders", { product: "saffron" })).structuredContent;
    expect(saffron.matching.orders).toBe(1);
    expect(saffron.orders[0].order_id).toBe("SO-10321");
  });

  it("treats % and _ in a name as plain characters, not wildcards", async () => {
    const result = await ok(full, "list_orders", { customer: "%" });
    expect(result.structuredContent.matching.orders).toBe(0);
    expect(result.content[0].text).toContain("No orders match");
  });

  it("refuses a made-up cursor, and a cursor used with different filters", async () => {
    expect(errorText(await callTool(full, "list_orders", { cursor: "not-a-cursor" }))).toContain("cursor is not one this tool returned");
    const first = (await ok(full, "list_orders", { limit: 5 })).structuredContent;
    expect(errorText(await callTool(full, "list_orders", { limit: 5, cursor: first.nextCursor, customer: "indus" }))).toContain(
      "different filters",
    );
  });

  it("refuses bad input with a message that says how to fix it", async () => {
    expect(errorText(await callTool(full, "list_orders", { from: "2026-12-01", to: "2026-01-01" }))).toContain("Swap them");
    expect(errorText(await callTool(full, "list_orders", { limit: 500 }))).toMatch(/limit/);
    expect(errorText(await callTool(full, "list_orders", { customer: "" }))).toContain("customer must not be empty");
    expect(errorText(await callTool(full, "list_orders", { org_id: half.orgId }))).toMatch(/org_id/);
  });

  it("lists only the caller's company's orders", async () => {
    const { orders } = await allPages(half, {}, 50);
    const halfSummary = (await ok(half, "list_orders")).structuredContent.matching;
    expect(orders).toHaveLength(halfSummary.orders);
    expect(halfSummary.revenue).toBe("2168715.00");
    expect(orders.every((o) => o.order_date <= "2026-06-30")).toBe(true);
  });

  it("says plainly when the company has no orders", async () => {
    const result = await ok(empty, "list_orders");
    expect(result.structuredContent).toEqual({ orders: [], nextCursor: null, matching: { orders: 0, revenue: "0.00" } });
    expect(result.content[0].text).toContain("no sales data yet");
  });
});

describe("get_sales_summary", () => {
  it("by month: every month, matching answer_business_question, with the year's total", async () => {
    const { structuredContent: s } = await ok(full, "get_sales_summary", { group_by: "month" });
    const monthly = (await ok(full, "answer_business_question", { question: "monthly_revenue" })).structuredContent.rows;
    expect(s.rows).toEqual(monthly);
    expect(s.rows).toHaveLength(12);
    expect(s.totals).toEqual({ orders: 367, months: 12, products: 14, customers: 12, revenue: "4329305.00" });
    expect(s.groups).toBe(12);
    expect(s.other_revenue).toBeNull();
  });

  it("by product: the top few, and the rest added up so the totals still match", async () => {
    const { structuredContent: s, content } = await ok(full, "get_sales_summary", { group_by: "product", limit: 3 });
    const top = (await ok(full, "answer_business_question", { question: "top_products", limit: 3 })).structuredContent.rows;
    expect(s.rows).toEqual(top);
    expect(s.groups).toBe(14);
    const shown = s.rows.reduce((sum: bigint, r: { revenue: string }) => sum + cents(r.revenue), 0n);
    expect(shown + cents(s.other_revenue)).toBe(cents(s.totals.revenue));
    expect(content[0].text).toContain("The other 11 products add up to PKR");
  });

  it("by customer, for a date range", async () => {
    const { structuredContent: s } = await ok(full, "get_sales_summary", { group_by: "customer", from: "2026-11-01", to: "2026-11-30", limit: 50 });
    expect(s.from).toBe("2026-11-01");
    expect(s.rows).toHaveLength(s.groups);
    expect(s.other_revenue).toBeNull();
    const shown = s.rows.reduce((sum: bigint, r: { revenue: string }) => sum + cents(r.revenue), 0n);
    expect(shown).toBe(cents(s.totals.revenue));
  });

  it("totals only the caller's company", async () => {
    const { structuredContent: s } = await ok(half, "get_sales_summary", { group_by: "month" });
    expect(s.totals.months).toBe(6);
    expect(s.totals.revenue).toBe("2168715.00");
  });

  it("refuses an unknown grouping, and says plainly when there is no data", async () => {
    expect(errorText(await callTool(full, "get_sales_summary", { group_by: "region" }))).toContain("group_by must be one of");
    const result = await ok(empty, "get_sales_summary", { group_by: "product" });
    expect(result.structuredContent.rows).toEqual([]);
    expect(result.content[0].text).toContain("no sales data yet");
  });
});

describe("tools/list", () => {
  it("marks both tools read-only, and their inputs strict", async () => {
    const message = await rpc(full, "tools/list");
    for (const name of ["list_orders", "get_sales_summary"]) {
      const tool = message.result.tools.find((t: { name: string }) => t.name === name);
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description).toMatch(/Use this when/);
    }
  });
});
