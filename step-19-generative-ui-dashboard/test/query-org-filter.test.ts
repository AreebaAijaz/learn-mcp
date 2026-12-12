import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createOrder, OrderInputError } from "../src/create-order";
import { forTenant, type Db } from "../src/db";
import { listOrders, SUMMARY_GROUP_NAMES, summarizeSales } from "../src/orders";
import { answerQuestion, compareDesigns, COMPARISON_NAMES, describeSchema, QUESTION_NAMES } from "../src/sales";
import { embedProducts, loadPolicies } from "../scripts/embed-core";
import { testEmbedder, TEST_EMBEDDING_MODEL, toPgVector } from "../src/embedding";
import { countPassages, countSearchableProducts, nearestPassages, nearestProducts } from "../src/policies";
import { asOwner, asOwnerFor } from "./helpers/owner";

// THE QUERY CHECK: the bug the data matrix can't see.
//
// Row-level security hides other companies' rows from stockroom_app, so a tool
// query that FORGETS its `org_id = $1` filter still returns the right answer
// through the server, and the data matrix passes. The missing filter is still
// a bug: it is one policy change, one role with BYPASSRLS or one copied query
// away from a leak, and it is the only guard on a database without policies.
//
// So this file runs every query the tools use with row-level security out of
// the way: as the OWNER role, which on Neon has BYPASSRLS. It plants a second
// company whose rows collide with the demo company's on purpose (customer 1,
// product 1, category 1, order SO-10001), then demands that every query give
// the demo company EXACTLY the same answer as it does through the server with
// row-level security on. A query with a missing or partial org_id filter picks
// up the planted rows and fails here.

// Each test here makes many real round trips to Neon (tool calls or queries),
// so allow more than the suite-wide 30 seconds.
vi.setConfig({ testTimeout: 180_000 });

const A = "org_demo";
const B = "org_qcheck_bravo";
const MARKER = "Bravo QCheck";

beforeAll(async () => {
  await asOwnerFor(B, async (q) => {
    // The same IDs as the demo company's first category, customer and product,
    // and the same order number, so a join or lookup without org_id matches them.
    await q("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Bravo QCheck Category')", [B]);
    await q("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Bravo QCheck Customer', 'qcheck@bravo-only.pk', 'Bravo QCheck City')", [B]);
    await q("INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, 1, 'Bravo QCheck Tea', 1, 777.77)", [B]);
    for (const [id, day] of [["SO-10001", "2026-01-01"], ["SO-99999", "2026-06-15"]] as const) {
      await q("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, 1, $3::date)", [B, id, day]);
      await q("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 9, 777.77)", [B, id]);
    }
    await q(
      `INSERT INTO staging.flat_sales (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
                                       product_name, product_category, unit_price, quantity)
       VALUES (1, $1, 'SO-10001', DATE '2026-01-01', 'Bravo QCheck Customer', 'qcheck@bravo-only.pk', 'Bravo QCheck City',
               'Bravo QCheck Tea', 'Bravo QCheck Category', 777.77, 9)`,
      [B],
    );
    await q("INSERT INTO order_counters (org_id, last_number) VALUES ($1, 99999)", [B]);
  });

  // Step 8: the demo company gets Karakoram's policies and searchable
  // products; B gets a passage and a product embedded from the very text the
  // check searches for, so a search query without its org_id filter would
  // rank B's row FIRST.
  await asOwnerFor(A, async (q) => {
    const db: Db = { query: (text, params = []) => q(text, [...params]) };
    await loadPolicies(db, A, env.TEST_POLICIES.karakoram, testEmbedder);
    await embedProducts(db, A, testEmbedder);
  });
  const [policyVector, productVector] = await testEmbedder.embed([POLICY_QUERY, PRODUCT_QUERY]);
  await asOwnerFor(B, async (q) => {
    await q("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts.md', 'Bravo QCheck Discounts', 'qcheck')", [B]);
    await q(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'discounts.md', 3, 'Bravo QCheck rule', $2::vector, $3)",
      [B, toPgVector(policyVector!), TEST_EMBEDDING_MODEL],
    );
    await q(
      "UPDATE products SET description = 'Bravo QCheck description', description_embedding = $2::vector, description_embedding_model = $3 WHERE org_id = $1",
      [B, toPgVector(productVector!), TEST_EMBEDDING_MODEL],
    );
  });
});

const POLICY_QUERY = "Can I give a new customer 15% off their first order?";
const PRODUCT_QUERY = "a cold mango drink";

/**
 * Runs `fn` as the OWNER role in a transaction that is always rolled back,
 * with the demo company set (as the Worker would). Row-level security doesn't
 * filter anything here, because the owner bypasses it: only the queries' own
 * org_id filters keep company B out.
 */
async function asOwnerBypassingRls<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
    return await fn({ query: async (text, params = []) => (await client.query(text, [...params])).rows });
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** Every read query the tools run, for company `orgId`, with their main options. */
async function everyRead(db: Db, orgId: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const question of QUESTION_NAMES) {
    out[question] = await answerQuestion(db, orgId, question, { limit: 50 });
    out[`${question} (Jan to Jun)`] = await answerQuestion(db, orgId, question, { from: "2026-01-01", to: "2026-06-30", limit: 5 });
  }
  for (const comparison of COMPARISON_NAMES) out[`compare ${comparison}`] = await compareDesigns(db, orgId, comparison);
  out.describe_schema = await describeSchema(db);
  const first = await listOrders(db, orgId, {}, { limit: 50, userId: "query-check" });
  out["list_orders page 1"] = first;
  out["list_orders page 2"] = await listOrders(db, orgId, {}, { limit: 50, cursor: first.nextCursor!, userId: "query-check" });
  out["list_orders customer"] = await listOrders(db, orgId, { customer: "a" }, { limit: 50, userId: "query-check" });
  out["list_orders product"] = await listOrders(db, orgId, { product: "o" }, { limit: 50, userId: "query-check" });
  out["list_orders one day"] = await listOrders(db, orgId, { from: "2026-01-01", to: "2026-01-01" }, { limit: 50, userId: "query-check" });
  for (const group of SUMMARY_GROUP_NAMES) out[`summary ${group}`] = await summarizeSales(db, orgId, group, { limit: 50 });
  // Step 8's searches, asking for more rows than the tools do.
  const [policyVector, productVector] = await testEmbedder.embed([POLICY_QUERY, PRODUCT_QUERY]);
  out["policy search"] = await nearestPassages(db, orgId, policyVector!, TEST_EMBEDDING_MODEL, 50);
  out["policy count"] = await countPassages(db, orgId, TEST_EMBEDDING_MODEL);
  out["product search"] = await nearestProducts(db, orgId, productVector!, TEST_EMBEDDING_MODEL, 50);
  out["product count"] = await countSearchableProducts(db, orgId, TEST_EMBEDDING_MODEL);
  return out;
}

describe("the query check: every tool query, with row-level security out of the way", () => {
  it("runs as a role that really bypasses row-level security (otherwise this check proves nothing)", async () => {
    const [role] = await asOwner<{ bypass: boolean }>("SELECT rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user");
    expect(role!.bypass, "the owner role must have BYPASSRLS for this check to see what the queries alone return").toBe(true);
    // And it does see the planted company, which stockroom_app can't.
    const seen = await asOwnerBypassingRls((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [B]));
    expect(seen[0]!.n).toBe(1);
  });

  it("gives the demo company exactly the same answers without row-level security as with it", async () => {
    const withoutRls = await asOwnerBypassingRls((db) => everyRead(db, A));
    const withRls = await forTenant({ orgId: A, database: "HYPERDRIVE" }, (db) => everyRead(db, A), { readOnly: true });
    for (const key of Object.keys(withRls)) {
      const text = JSON.stringify(withoutRls[key]);
      expect(text.includes(MARKER), `${key}: shows company B's rows: its query is missing an org_id filter`).toBe(false);
      expect(withoutRls[key], `${key}: differs once row-level security is out of the way`).toEqual(withRls[key]);
    }
    // About fifty queries, run twice, each a round trip to Neon.
  }, 180_000);

  it("create_order finds only the demo company's customers and products, and numbers from its own orders", async () => {
    await asOwnerBypassingRls(async (db) => {
      await expect(createOrder(db, A, "user_qcheck", { customer: "Bravo QCheck Customer", orderDate: "2026-12-01", items: [{ product: "Sugar 1kg", quantity: 1 }] })).rejects.toBeInstanceOf(OrderInputError);
    });
    await asOwnerBypassingRls(async (db) => {
      await expect(createOrder(db, A, "user_qcheck", { customer: "Rawal Retail", orderDate: "2026-12-01", items: [{ product: "Bravo QCheck Tea", quantity: 1 }] })).rejects.toBeInstanceOf(OrderInputError);
    });
    await asOwnerBypassingRls(async (db) => {
      const [top] = await db.query<{ n: string }>("SELECT max(substring(order_id FROM 4)::bigint)::text AS n FROM orders WHERE org_id = $1", [A]);
      const order = await createOrder(db, A, "user_qcheck", { customer: "Rawal Retail", orderDate: "2026-12-01", items: [{ product: "Sugar 1kg", quantity: 2 }] });
      // Not SO-100000 (company B's counter or orders), and B's price 777.77 never appears.
      expect(order.order_id).toBe(`SO-${Number(top!.n) + 1}`);
      expect(JSON.stringify(order).includes(MARKER)).toBe(false);
      expect(order.lines).toHaveLength(1);
      expect(order.lines[0]!.unit_price).not.toBe("777.77");
    });
  });
});
