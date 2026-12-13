import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PAGE_SIZE } from "../src/reports";
import { callTool, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { putOnPlan } from "./helpers/billing";
import { asOwnerFor } from "./helpers/owner";

// STEP 13 regression: the report's totals by customer, product and month must
// be the SUM over every page the Workflow reads, not one page's figures. A
// report once showed the right top customer with one order's amount
// (Gulberg Grocers PKR 5,250.00 instead of 440,105.00), while the order count
// and total revenue were right.
//
// The company here gets the demo year plus EXTRA orders, so the read spans
// several pages, and every total the report saves is compared with one
// independent SQL aggregate over the same orders.

vi.setConfig({ testTimeout: 300_000 });

const EXTRA_ORDERS = 450;
let admin: Connection;

beforeAll(async () => {
  admin = await connectNewUser("Report Totals Admin");
  await seedCompany(admin.orgId);
  // Extra 2026 orders, one line each, spread over the company's own customers,
  // products and every month, so each customer and product appears on many pages.
  await asOwnerFor(admin.orgId, async (q) => {
    const customers = (await q("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id", [admin.orgId])).map((r) => r.customer_id);
    const products = (await q("SELECT product_id, list_price FROM products WHERE org_id = $1 ORDER BY product_id", [admin.orgId]));
    const rows = Array.from({ length: EXTRA_ORDERS }, (_, i) => ({
      id: `SO-${900000 + i}`,
      customer: customers[i % customers.length],
      date: `2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
      product: products[(i * 7) % products.length].product_id,
      price: products[(i * 7) % products.length].list_price,
      quantity: (i % 5) + 1,
    }));
    await q(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, r->>'id', (r->>'customer')::bigint, (r->>'date')::date FROM jsonb_array_elements($2::jsonb) r`,
      [admin.orgId, JSON.stringify(rows)],
    );
    await q(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, r->>'id', (r->>'product')::bigint, (r->>'quantity')::int, (r->>'price')::numeric FROM jsonb_array_elements($2::jsonb) r`,
      [admin.orgId, JSON.stringify(rows)],
    );
  });
  // Step 20: a paid plan, so a year-long report is a small share of the month and needs no cost confirmation
  // (test/billing.test.ts covers that confirmation on the free plan).
  await Promise.all([putOnPlan(admin.orgId, "pro")]);
});

let introspector: WorkflowIntrospector | undefined;
afterEach(async () => {
  await introspector?.dispose();
  introspector = undefined;
});

/** One independent aggregate of the year's orders, grouped by `key` (SQL written here, not in src/). */
const independent = (key: "customer" | "product" | "month") =>
  asOwnerFor(admin.orgId, (q) =>
    q(
      `SELECT ${key === "month" ? "to_char(o.order_date, 'YYYY-MM')" : key === "customer" ? "c.name" : "p.name"} AS k,
              count(DISTINCT o.order_id)::int AS orders,
              sum(i.quantity * i.unit_price) AS total
         FROM orders o
         JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         JOIN products p    ON p.org_id = o.org_id AND p.product_id = i.product_id
        WHERE o.org_id = $1 AND o.order_date >= '2026-01-01' AND o.order_date < '2027-01-01'
        GROUP BY 1
        ORDER BY sum(i.quantity * i.unit_price) DESC, 1`,
      [admin.orgId],
    ),
  ).then((rows) => rows.map((r) => ({ k: r.k as string, orders: r.orders as number, revenue: Number(r.total).toFixed(2) })));

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

describe("report totals across several pages", () => {
  it("equal an independent SQL aggregate for every customer, product and month, and in the summary", async () => {
    const [{ n: orders }] = await asOwnerFor(admin.orgId, (q) =>
      q("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= '2026-01-01' AND order_date < '2027-01-01'", [admin.orgId]),
    );
    expect(orders).toBe(367 + EXTRA_ORDERS);
    const pages = Math.ceil(orders / PAGE_SIZE);
    expect(pages).toBeGreaterThanOrEqual(3);

    introspector = await introspectWorkflow(env.SALES_REPORT);
    await introspector.modifyAll(async (m) => m.disableRetryDelays());
    const started = await callTool(admin, "start_sales_report", { year: 2026 });
    expect(started.result.isError ?? false, JSON.stringify(started.result.content)).toBe(false);
    const runId: string = started.result.structuredContent.run_id;
    const [instance] = await introspector.get();
    // Every page step ran: the last one has the page count in its name.
    await instance!.waitForStepResult({ name: `read orders page ${pages}` });
    await instance!.waitForStepResult({ name: "mark awaiting approval" });

    const [row] = await asOwnerFor(admin.orgId, (q) =>
      q("SELECT summary, totals_by_month, totals_by_product, totals_by_customer FROM reports WHERE org_id = $1 AND run_id = $2", [admin.orgId, runId]),
    );
    const [byCustomer, byProduct, byMonth] = await Promise.all([independent("customer"), independent("product"), independent("month")]);

    // Full tables, every row, in the same order (largest revenue first).
    expect(row.totals_by_customer.map((c: any) => ({ k: c.customer, orders: c.orders, revenue: c.revenue }))).toEqual(byCustomer);
    expect(row.totals_by_product.map((p: any) => ({ k: p.product, orders: p.orders, revenue: p.revenue }))).toEqual(byProduct);
    const months = row.totals_by_month.filter((m: any) => m.orders > 0).map((m: any) => ({ k: m.month, orders: m.orders, revenue: m.revenue }));
    expect([...months].sort((a, b) => Number(b.revenue) - Number(a.revenue) || a.k.localeCompare(b.k))).toEqual(byMonth);

    // The summary's leaders and totals.
    const total = byMonth.reduce((s, m) => s + Math.round(Number(m.revenue) * 100), 0);
    expect(row.summary).toMatchObject({
      orders,
      revenue: (total / 100).toFixed(2),
      customers: byCustomer.length,
      products: byProduct.length,
      top_customer: { name: byCustomer[0]!.k, revenue: byCustomer[0]!.revenue },
      top_product: { name: byProduct[0]!.k, revenue: byProduct[0]!.revenue },
      // Step 14: months are "YYYY-MM", and the best month is named with its year.
      best_month: { month: `${MONTHS[Number(byMonth[0]!.k.slice(5)) - 1]} ${byMonth[0]!.k.slice(0, 4)}`, revenue: byMonth[0]!.revenue },
    });
  });
});
