import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { callTool, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwner, asOwnerFor } from "./helpers/owner";
import { onShared } from "./helpers/tenants";

// THE DATA MATRIX (book lesson 19.12). Company Alpha tries to reach company
// Bravo's rows in every way the server offers: every business table, read and
// write, through the connector role; and every tool, resource and listing,
// through MCP. It must find nothing of Bravo's.
//
// It also checks the opposite: each company DOES see its own rows. Without
// that, a broken query that returns nothing at all would pass as "no leak".
//
// Both companies get the demo data, so their ordinary rows look the same.
// Bravo also gets MARKER rows no other company has (a customer, a category, a
// product, an order and a spreadsheet line, all named "Bravo Marker ..."). Any
// marker in Alpha's results is a leak; Alpha's totals must also stay exactly
// the demo company's.

// Each test here makes many real round trips to Neon (tool calls or queries),
// so allow more than the suite-wide 30 seconds.
vi.setConfig({ testTimeout: 180_000 });

let alpha: Connection;
let bravo: Connection;

const MARKERS = ["Bravo Marker", "Bravoville", "bravo-only.pk", "SO-90001"];
const DEMO = { orders: 367, revenue: "4329305.00", flatLines: 908, customers: 12, products: 14 };

// The tables that hold company rows (row-level-security.test.ts checks that
// this is all of them), and which of them stockroom_app may write.
const TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.order_counters",
  // Step 12: bulk imports and the outcome of each row.
  "public.imports",
  "public.import_rows",
  "staging.flat_sales",
];

/** Plants one import with one imported row for a company (step 12's tables). */
const plantImport = (q: (sql: string, params?: unknown[]) => Promise<unknown>, orgId: string, importId: string) =>
  q("INSERT INTO imports (org_id, import_id, created_by, total_rows, batches) VALUES ($1, $2::uuid, 'marker-user', 1, 1)", [orgId, importId]).then(() =>
    q("INSERT INTO import_rows (org_id, import_id, row_number, status, order_id) VALUES ($1, $2::uuid, 1, 'imported', 'SO-90001')", [orgId, importId]),
  );
const BRAVO_IMPORT = crypto.randomUUID();

let bravoIds: { customer: string; product: string };

beforeAll(async () => {
  alpha = await connectNewUser("Matrix Alpha");
  bravo = await connectNewUser("Matrix Bravo");
  await seedCompany(alpha.orgId);
  await seedCompany(bravo.orgId);

  bravoIds = await asOwnerFor(bravo.orgId, async (q) => {
    const [cat] = await q("INSERT INTO categories (org_id, name) VALUES ($1, 'Bravo Marker Category') RETURNING category_id::text AS id", [bravo.orgId]);
    const [cus] = await q(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bravo Marker Customer', 'marker@bravo-only.pk', 'Bravoville') RETURNING customer_id::text AS id",
      [bravo.orgId],
    );
    const [pro] = await q(
      "INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'Bravo Marker Tea', $2::bigint, 999.99) RETURNING product_id::text AS id",
      [bravo.orgId, cat.id],
    );
    await q("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-90001', $2::bigint, DATE '2026-06-15')", [bravo.orgId, cus.id]);
    await q("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-90001', $2::bigint, 7, 999.99)", [
      bravo.orgId,
      pro.id,
    ]);
    await q(
      `INSERT INTO staging.flat_sales (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
                                       product_name, product_category, unit_price, quantity)
       VALUES (900001, $1, 'SO-90001', DATE '2026-06-15', 'Bravo Marker Customer', 'marker@bravo-only.pk', 'Bravoville',
               'Bravo Marker Tea', 'Bravo Marker Category', 999.99, 7)`,
      [bravo.orgId],
    );
    await q("INSERT INTO order_counters (org_id, last_number) VALUES ($1, 90001)", [bravo.orgId]);
    await plantImport(q, bravo.orgId, BRAVO_IMPORT);
    return { customer: cus.id, product: pro.id };
  });
  // Alpha's own counter row, for the update checks below.
  await asOwnerFor(alpha.orgId, (q) => q("INSERT INTO order_counters (org_id, last_number) VALUES ($1, 10367)", [alpha.orgId]));
  await asOwnerFor(alpha.orgId, (q) => plantImport(q, alpha.orgId, crypto.randomUUID()));
});

/** Fails if any Bravo marker or Bravo's company ID appears in `value`. */
function expectNoBravo(label: string, value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of [...MARKERS, bravo.orgId]) expect(text.includes(marker), `${label} shows "${marker}"`).toBe(false);
}

// `any` because these are raw JSON results off the wire; the tests check their shape.
async function tool(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const message = await callTool(who, name, args);
  expect(message.error, `${name}: ${JSON.stringify(message.error)}`).toBeUndefined();
  return message.result;
}

/** What a statement fails with when Alpha runs it, or undefined if it succeeds. */
async function alphaError(sql: string, params: unknown[] = []): Promise<{ code?: string; message: string } | undefined> {
  return forTenant(onShared(alpha), (db) => db.query(sql, params)).then(
    () => undefined,
    (e: unknown) => ({ code: (e as { code?: string }).code, message: String((e as Error).message) }),
  );
}

describe("the data matrix: every table, as the connector role", () => {
  it("shows Alpha only Alpha's rows in every table, and some of them", async () => {
    for (const t of TABLES) {
      const [row] = await forTenant(onShared(alpha), (db) =>
        db.query<{ total: number; foreign: number; bravo: number }>(
          `SELECT count(*)::int AS total,
                  (count(*) FILTER (WHERE org_id <> $1))::int AS foreign,
                  (count(*) FILTER (WHERE org_id = $2))::int AS bravo
             FROM ${t}`,
          [alpha.orgId, bravo.orgId],
        ),
      );
      expect(row!.foreign, `${t}: rows of another company`).toBe(0);
      expect(row!.bravo, `${t}: Bravo's rows`).toBe(0);
      expect(row!.total, `${t}: Alpha's own rows`).toBeGreaterThan(0);
    }
  });

  it("shows Alpha none of Bravo's rows even when a query asks for them by company", async () => {
    for (const t of TABLES) {
      const [row] = await forTenant(onShared(alpha), (db) => db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [bravo.orgId]));
      expect(row!.n, t).toBe(0);
    }
  });

  it("shows Bravo its own marker rows (the matrix can tell 'hidden' from 'missing')", async () => {
    const [row] = await forTenant(onShared(bravo), (db) =>
      db.query<{ c: number; p: number; o: number; f: number }>(
        `SELECT (SELECT count(*)::int FROM customers WHERE name = 'Bravo Marker Customer') AS c,
                (SELECT count(*)::int FROM products WHERE name = 'Bravo Marker Tea') AS p,
                (SELECT count(*)::int FROM orders WHERE order_id = 'SO-90001') AS o,
                (SELECT count(*)::int FROM staging.flat_sales WHERE row_no = 900001) AS f`,
      ),
    );
    expect(row).toEqual({ c: 1, p: 1, o: 1, f: 1 });
  });

  it("refuses every attempt by Alpha to write a row for Bravo", async () => {
    // Where stockroom_app may INSERT, row-level security's WITH CHECK refuses
    // the row; elsewhere the role has no INSERT right at all. Either way: 42501.
    const attempts: Array<[table: string, sql: string, params: unknown[], byPolicy: boolean]> = [
      ["orders", "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-90002', $2::bigint, DATE '2026-06-16')", [bravo.orgId, bravoIds.customer], true],
      ["order_items", "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-90001', $2::bigint, 1, 1)", [bravo.orgId, bravoIds.product], true],
      ["order_counters", "INSERT INTO order_counters (org_id, last_number) VALUES ($1, 5)", [bravo.orgId], true],
      ["imports", "INSERT INTO imports (org_id, import_id, created_by, total_rows, batches) VALUES ($1, gen_random_uuid(), 'alpha', 1, 1)", [bravo.orgId], true],
      ["import_rows", "INSERT INTO import_rows (org_id, import_id, row_number, status, reason_code, reason) VALUES ($1, $2::uuid, 2, 'failed', 'gave_up', 'planted by Alpha')", [bravo.orgId, BRAVO_IMPORT], true],
      ["categories", "INSERT INTO categories (org_id, name) VALUES ($1, 'Planted by Alpha')", [bravo.orgId], false],
      ["customers", "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted', 'p@planted.pk', 'X')", [bravo.orgId], false],
      ["products", "INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'Planted', 1, 1)", [bravo.orgId], false],
      ["staging.flat_sales", "INSERT INTO staging.flat_sales (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity) VALUES (900002, $1, 'SO-1', DATE '2026-01-01', 'a', 'b', 'c', 'd', 'e', 1, 1)", [bravo.orgId], false],
    ];
    for (const [table, sql, params, byPolicy] of attempts) {
      const error = await alphaError(sql, params);
      expect(error?.code, `${table}: Alpha wrote a row for Bravo`).toBe("42501");
      if (byPolicy) expect(error!.message, table).toMatch(/row-level security/);
    }
  });

  it("refuses Alpha moving its own row into Bravo, and changing Bravo's row", async () => {
    const moved = await alphaError("UPDATE order_counters SET org_id = $1 WHERE org_id = $2", [bravo.orgId, alpha.orgId]);
    expect(moved?.message).toMatch(/row-level security/);
    // Bravo's counter is invisible to Alpha, so the update finds nothing to change.
    const changed = await forTenant(onShared(alpha), (db) =>
      db.query("UPDATE order_counters SET last_number = last_number + 1 WHERE org_id = $1 RETURNING org_id", [bravo.orgId]),
    );
    expect(changed).toEqual([]);
    const [counter] = await asOwner<{ n: string }>("SELECT last_number::text AS n FROM order_counters WHERE org_id = $1", [bravo.orgId]);
    expect(counter!.n).toBe("90001");
  });

  it("shows a connection with no company set nothing in any table", async () => {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    client.on("error", () => {});
    await client.connect();
    try {
      for (const t of TABLES) {
        const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
        expect(rows[0]!.n, t).toBe(0);
      }
    } finally {
      await client.end();
    }
  });
});

describe("the data matrix: every tool, as Alpha over MCP", () => {
  const QUESTIONS = [
    "monthly_revenue",
    "top_products",
    "top_customers",
    "revenue_by_category",
    "revenue_by_city",
    "average_order_value",
    "customer_last_order",
    "products_not_sold",
    "price_changes",
    "busiest_weekdays",
  ];

  it("answer_business_question: all ten questions, with no Bravo rows and Alpha's exact totals", async () => {
    for (const question of QUESTIONS) {
      const result = await tool(alpha, "answer_business_question", { question, limit: 50 });
      expect(result.isError ?? false, question).toBe(false);
      expectNoBravo(`answer_business_question ${question}`, result);
    }
    const aov = (await tool(alpha, "answer_business_question", { question: "average_order_value" })).structuredContent.rows[0];
    expect([aov.orders, aov.revenue]).toEqual([DEMO.orders, DEMO.revenue]);
  });

  it("compare_designs: every comparison, with only Alpha's spreadsheet", async () => {
    for (const comparison of ["counts", "customer_cities", "revenue_by_category", "product_prices"]) {
      const result = await tool(alpha, "compare_designs", { comparison });
      expect(result.isError ?? false, comparison).toBe(false);
      expectNoBravo(`compare_designs ${comparison}`, result);
    }
    const counts = (await tool(alpha, "compare_designs", { comparison: "counts" })).structuredContent;
    expect(counts.flat[0].order_lines).toBe(DEMO.flatLines);
  });

  it("list_orders: every page and filter, with Alpha's own count", async () => {
    let cursor: string | undefined;
    let seen = 0;
    do {
      const result = await tool(alpha, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      expectNoBravo("list_orders page", result);
      seen += result.structuredContent.orders.length;
      cursor = result.structuredContent.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toBe(DEMO.orders);
    const first = (await tool(alpha, "list_orders")).structuredContent;
    expect(first.matching).toEqual({ orders: DEMO.orders, revenue: DEMO.revenue });
    for (const filter of [{ customer: "Bravo" }, { product: "Bravo" }, { from: "2026-06-15", to: "2026-06-15" }]) {
      const result = await tool(alpha, "list_orders", filter);
      expectNoBravo(`list_orders ${JSON.stringify(filter)}`, result);
    }
    expect((await tool(alpha, "list_orders", { customer: "Bravo" })).structuredContent.matching.orders).toBe(0);
    // Twelve full tool calls (sign-in check, transaction, queries) to Neon.
  }, 180_000);

  it("get_sales_summary: every grouping, counting only Alpha's customers and products", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const result = await tool(alpha, "get_sales_summary", { group_by, limit: 50 });
      expect(result.isError ?? false, group_by).toBe(false);
      expectNoBravo(`get_sales_summary ${group_by}`, result);
    }
    const totals = (await tool(alpha, "get_sales_summary", { group_by: "customer", limit: 50 })).structuredContent.totals;
    expect(totals).toMatchObject({ orders: DEMO.orders, customers: DEMO.customers, products: DEMO.products, revenue: DEMO.revenue });
  });

  it("create_order: Bravo's customer and product don't exist for Alpha, and nothing is written for Bravo", async () => {
    const customer = await tool(alpha, "create_order", { customer: "Bravo Marker Customer", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(customer.isError).toBe(true);
    expect(customer.content[0].text).toContain("No customer named");
    const product = await tool(alpha, "create_order", { customer: "Rawal Retail", items: [{ product: "Bravo Marker Tea", quantity: 1 }] });
    expect(product.isError).toBe(true);
    expect(product.content[0].text).toContain("No product named");
    // A good order for Alpha numbers from Alpha's counter, not Bravo's 90001.
    const made = await tool(alpha, "create_order", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(made.structuredContent.order_id).toBe("SO-10368");
    const [bravoOrders] = await asOwner<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [bravo.orgId]);
    expect(bravoOrders!.n).toBe(DEMO.orders + 1); // the demo orders and SO-90001, nothing from Alpha
  });

  it("describe_schema, whoami, list_company_members, the schema resource and the prompt show nothing of Bravo's", async () => {
    for (const name of ["describe_schema", "whoami", "list_company_members"]) {
      const result = await tool(alpha, name);
      expect(result.isError ?? false, name).toBe(false);
      expectNoBravo(name, result);
      expect(JSON.stringify(result).includes(bravo.email), `${name} shows Bravo's member`).toBe(false);
    }
    const resource = await rpc(alpha, "resources/read", { uri: "schema://sales" }, "schema://sales");
    // A real read, not an error: otherwise "nothing of Bravo's" would prove nothing.
    expect(resource.result?.contents?.[0]?.text, JSON.stringify(resource.error)).toContain("orders");
    expectNoBravo("schema://sales", resource);
    const prompts = await rpc(alpha, "prompts/list");
    for (const prompt of prompts.result.prompts as Array<{ name: string; arguments?: Array<{ name: string; required?: boolean }> }>) {
      const args = Object.fromEntries((prompt.arguments ?? []).filter((a) => a.required).map((a) => [a.name, "2026-06-15"]));
      expectNoBravo(`prompt ${prompt.name}`, await rpc(alpha, "prompts/get", { name: prompt.name, arguments: args }));
    }
  });
});

describe("the data matrix, the other way round: Bravo sees its own rows through the tools", () => {
  it("finds Bravo's marker order, customer and product, and Bravo's own totals", async () => {
    const orders = (await tool(bravo, "list_orders", { customer: "Bravo Marker" })).structuredContent;
    expect(orders.orders.map((o: { order_id: string }) => o.order_id)).toEqual(["SO-90001"]);
    const products = (await tool(bravo, "get_sales_summary", { group_by: "product", limit: 50 })).structuredContent;
    expect(products.rows.some((r: { product: string }) => r.product === "Bravo Marker Tea")).toBe(true);
    const aov = (await tool(bravo, "answer_business_question", { question: "average_order_value" })).structuredContent.rows[0];
    expect(aov.orders).toBe(DEMO.orders + 1);
    const flat = (await tool(bravo, "compare_designs", { comparison: "counts" })).structuredContent;
    expect(flat.flat[0].order_lines).toBe(DEMO.flatLines + 1);
  });
});
