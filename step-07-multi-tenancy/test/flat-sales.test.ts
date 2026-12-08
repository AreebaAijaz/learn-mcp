import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";

// 0001_flat_sales, as applied to this run's test database by the real runner.
// These pin down the facts db/anomalies.sql and the normalization walkthrough
// rely on, so a later edit to the data can't quietly remove a planted problem.

type Count = { n: number };
/** Reads as the Worker does: the connector role, with the demo company set for row-level security. */
const asDemo = <T>(fn: Parameters<typeof forTenant<T>>[1]) => forTenant({ orgId: "org_demo", database: "HYPERDRIVE" }, fn, { readOnly: true });
const one =async (sql: string): Promise<number> => (await asDemo((db) => db.query<Count>(sql)))[0]!.n;

describe("staging.flat_sales", () => {
  // Other test files add companies of their own, so every query here reads
  // the demo company only.
  it("holds a year of order lines for the demo company", async () => {
    const [stats] = await asDemo((db) =>
      db.query<{ lines: number; orders: number; first: string; last: string }>(`
        SELECT count(*)::int AS lines, count(DISTINCT order_id)::int AS orders,
               min(order_date)::text AS first, max(order_date)::text AS last
          FROM staging.flat_sales WHERE org_id = 'org_demo'`),
    );
    expect(stats).toEqual({ lines: 908, orders: 367, first: "2026-01-01", last: "2026-12-30" });
  });

  it("repeats each order's customer on every line of that order", async () => {
    // One order, one customer: the repeated details agree within an order.
    expect(
      await one(`SELECT count(*)::int AS n FROM (
                   SELECT order_id FROM staging.flat_sales WHERE org_id = 'org_demo' GROUP BY order_id
                   HAVING count(DISTINCT customer_email) > 1) x`),
    ).toBe(0);
  });

  it("has six cells with several products in them (the 1NF problem)", async () => {
    expect(await one("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'org_demo' AND product_name LIKE '%,%'")).toBe(6);
  });

  it("already shows an update anomaly: Indus Grocers has two cities", async () => {
    const rows = await asDemo((db) =>
      db.query<{ customer_name: string; cities: string }>(`
        SELECT customer_name, string_agg(DISTINCT customer_city, ' / ' ORDER BY customer_city) AS cities
          FROM staging.flat_sales WHERE org_id = 'org_demo' GROUP BY customer_name
        HAVING count(DISTINCT customer_city) > 1`),
    );
    expect(rows).toEqual([{ customer_name: "Indus Grocers", cities: "Hyderabad / Karachi" }]);
  });

  it("keeps Rawal Retail and Saffron 1g on one order only (the delete anomaly)", async () => {
    expect(
      await one("SELECT count(DISTINCT order_id)::int AS n FROM staging.flat_sales WHERE org_id = 'org_demo' AND customer_name = 'Rawal Retail'"),
    ).toBe(1);
    expect(await one("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'org_demo' AND product_name = 'Saffron 1g'")).toBe(1);
  });

  it("refuses an order line with no order (the insert anomaly)", async () => {
    // As the OWNER role: this checks the table's NOT NULL constraint, and the
    // server's role may not write to staging.flat_sales at all.
    await expect(
      forTenant(
        { orgId: "org_demo", database: "HYPERDRIVE" },
        (db) =>
          db.query(
            `INSERT INTO staging.flat_sales (row_no, org_id, product_name, product_category, unit_price)
             VALUES (100000, 'org_demo', 'Green Tea 25 bags', 'Beverages', 360.00)`,
          ),
        { connectionString: env.TEST_OWNER_DATABASE_URL },
      ),
    ).rejects.toThrow(/null value in column "order_id"/);
  });

  it("shows the oil price rise: old lines keep the old price", async () => {
    const prices = await asDemo((db) =>
      db.query<{ unit_price: string }>(
        "SELECT DISTINCT unit_price FROM staging.flat_sales WHERE org_id = 'org_demo' AND product_name = 'Cooking Oil 3L' ORDER BY 1",
      ),
    );
    expect(prices.map((p) => p.unit_price)).toEqual(["1890.00", "2090.00"]);
  });
});
