import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { copyDemoCompany, DEMO_ORG } from "../scripts/seed-core";
import { forTenant } from "../src/db";

// The 3NF tables made by 0002 to 0004, on this run's test database. Changes
// run inside BEGIN ... ROLLBACK on one connection, so no test sees another's
// rows and the data stays as the migrations left it. Other test files add
// companies of their own, so every count here reads the demo company only.

type Row = Record<string, unknown>;

/** Runs `fn` in a transaction that is always rolled back. */
async function inRollback<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

// Reads as the Worker does: the connector role, with the demo company set for row-level security.
const q = <R extends Row>(sql: string, params: unknown[] = []) =>
  forTenant({ orgId: DEMO_ORG, database: "HYPERDRIVE" }, (db) => db.query<R>(sql, params), { readOnly: true });

describe("the normalized tables", () => {
  it("hold every customer, category, product, order and order line once", async () => {
    const [counts] = await q<Row>(`
      SELECT (SELECT count(*)::int FROM customers   WHERE org_id = 'org_demo') AS customers,
             (SELECT count(*)::int FROM categories  WHERE org_id = 'org_demo') AS categories,
             (SELECT count(*)::int FROM products    WHERE org_id = 'org_demo') AS products,
             (SELECT count(*)::int FROM orders      WHERE org_id = 'org_demo') AS orders,
             (SELECT count(*)::int FROM order_items WHERE org_id = 'org_demo') AS order_items`);
    // 908 flat rows: six list cells holding 13 products become 13 lines, so 915.
    expect(counts).toEqual({ customers: 12, categories: 6, products: 14, orders: 367, order_items: 915 });
  });

  it("keep total revenue exactly the same as the flat table", async () => {
    const [r] = await q<{ flat: string; normalized: string }>(`
      SELECT (SELECT sum(unit_price * quantity) FROM staging.flat_sales WHERE org_id = 'org_demo')::text AS flat,
             (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = 'org_demo')::text        AS normalized`);
    expect(r!.normalized).toBe(r!.flat);
  });

  it("store each customer's city once (Indus Grocers is in Karachi, its latest city)", async () => {
    const rows = await q<{ city: string }>("SELECT city FROM customers WHERE org_id = 'org_demo' AND email = 'hello@indusgrocers.pk'");
    expect(rows).toEqual([{ city: "Karachi" }]);
  });

  it("split a list cell into one order line per product, each at its own price", async () => {
    const rows = await q<{ name: string; unit_price: string }>(`
      SELECT p.name, i.unit_price::text AS unit_price
        FROM order_items i JOIN products p USING (org_id, product_id)
        JOIN staging.flat_sales f ON f.org_id = i.org_id AND f.order_id = i.order_id
       WHERE f.org_id = 'org_demo' AND f.product_name = 'Basmati Rice 5kg, Cooking Oil 3L'
       ORDER BY p.name`);
    expect(rows).toEqual([
      { name: "Basmati Rice 5kg", unit_price: "2450.00" },
      { name: "Cooking Oil 3L", unit_price: "1890.00" },
    ]);
  });

  it("keep the old sale price on order lines when the catalog price is higher (the copy on purpose)", async () => {
    const [oil] = await q<{ list_price: string; sold_at: string }>(`
      SELECT p.list_price::text AS list_price,
             string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS sold_at
        FROM products p JOIN order_items i USING (org_id, product_id)
       WHERE p.org_id = 'org_demo' AND p.name = 'Cooking Oil 3L' GROUP BY p.list_price`);
    expect(oil).toEqual({ list_price: "2090.00", sold_at: "1890.00, 2090.00" });
  });

  it("have dropped the in-between 1NF and 2NF tables, keeping only the flat table in staging", async () => {
    const rows = await q<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'staging' ORDER BY 1",
    );
    expect(rows.map((r) => r.table_name)).toEqual(["flat_sales"]);
  });
});

describe("the anomalies are gone", () => {
  it("update: a customer's new email is one row changed", async () => {
    await inRollback(async (c) => {
      const result = await c.query(
        "UPDATE customers SET email = 'purchasing@lahoremart.pk' WHERE org_id = $1 AND email = 'buying@lahoremart.pk'",
        [DEMO_ORG],
      );
      expect(result.rowCount).toBe(1);
    });
  });

  it("insert: a product can exist before anyone buys it", async () => {
    await inRollback(async (c) => {
      await c.query(
        `INSERT INTO products (org_id, name, category_id, list_price)
         SELECT $1, 'Green Tea 25 bags', category_id, 360.00 FROM categories WHERE org_id = $1 AND name = 'Beverages'`,
        [DEMO_ORG],
      );
      const { rows } = await c.query("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [DEMO_ORG]);
      expect(rows[0].n).toBe(15);
    });
  });

  it("delete: cancelling Rawal Retail's only order keeps the customer and Saffron", async () => {
    await inRollback(async (c) => {
      const deleted = await c.query(
        `DELETE FROM orders WHERE org_id = $1
            AND customer_id = (SELECT customer_id FROM customers WHERE org_id = $1 AND name = 'Rawal Retail')`,
        [DEMO_ORG],
      );
      expect(deleted.rowCount).toBe(1);
      const { rows } = await c.query(
        `SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1 AND name = 'Rawal Retail') AS customer,
                (SELECT count(*)::int FROM products  WHERE org_id = $1 AND name = 'Saffron 1g')   AS product,
                (SELECT count(*)::int FROM order_items WHERE org_id = $1 AND order_id = 'SO-10321') AS lines`,
        [DEMO_ORG],
      );
      // The order's lines went with it (ON DELETE CASCADE); nothing else did.
      expect(rows[0]).toEqual({ customer: 1, product: 1, lines: 0 });
    });
  });
});

describe("constraints", () => {
  it("refuse an order that points at another company's customer", async () => {
    await inRollback(async (c) => {
      // Customer 1 exists only in the demo company. With org_id in the foreign
      // key, company org_other can't reach it.
      await expect(
        c.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('org_other', 'SO-1', 1, DATE '2026-12-01')"),
      ).rejects.toThrow(/violates foreign key constraint/);
    });
  });

  it("allow the same email in two companies, but not twice in one", async () => {
    await inRollback(async (c) => {
      await c.query("INSERT INTO customers (org_id, name, email, city) VALUES ('org_other', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi')");
      await expect(
        c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Copy', 'orders@karachifoods.pk', 'Karachi')", [DEMO_ORG]),
      ).rejects.toThrow(/duplicate key value violates unique constraint/);
    });
  });

  it("refuse a zero quantity, a negative price and an uppercase email", async () => {
    for (const sql of [
      "UPDATE order_items SET quantity = 0 WHERE org_id = 'org_demo' AND order_id = 'SO-10001'",
      "UPDATE products SET list_price = -1 WHERE org_id = 'org_demo' AND name = 'Sugar 1kg'",
      "UPDATE customers SET email = 'Orders@KarachiFoods.pk' WHERE org_id = 'org_demo' AND name = 'Karachi Foods'",
    ]) {
      await inRollback(async (c) => {
        await expect(c.query(sql)).rejects.toThrow(/violates check constraint/);
      });
    }
  });
});

describe("the seed", () => {
  it("copies the demo company into another company, keeping its IDs", async () => {
    await inRollback(async (c) => {
      const counts = await copyDemoCompany(c, "org_seed_test");
      expect(counts).toEqual({
        categories: 6,
        customers: 12,
        products: 14,
        orders: 367,
        order_items: 915,
        "staging.flat_sales": 908,
      });
      const { rows } = await c.query(`
        SELECT (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = 'org_seed_test')::text AS copied,
               (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = 'org_demo')::text      AS demo`);
      expect(rows[0].copied).toBe(rows[0].demo);
      // A second copy into the same company is refused.
      await expect(copyDemoCompany(c, "org_seed_test")).rejects.toThrow(/already has sales data/);
    });
  });

  it("refuses the demo company itself and a malformed ID", async () => {
    await inRollback(async (c) => {
      await expect(copyDemoCompany(c, DEMO_ORG)).rejects.toThrow(/demo company itself/);
      await expect(copyDemoCompany(c, "x'; DROP TABLE orders; --")).rejects.toThrow(/doesn't look like a company ID/);
    });
  });
});
