import { describe, expect, it } from "vitest";
import { withDb } from "../src/db";

// 0001_flat_sales, as applied to this run's test database by the real runner.
// These pin down the facts db/anomalies.sql and the normalization walkthrough
// rely on, so a later edit to the data can't quietly remove a planted problem.

type Count = { n: number };
const one = async (sql: string): Promise<number> => (await withDb((db) => db.query<Count>(sql)))[0]!.n;

describe("staging.flat_sales", () => {
  it("holds a year of order lines, all for the demo company", async () => {
    const [stats] = await withDb((db) =>
      db.query<{ lines: number; orders: number; first: string; last: string; orgs: number }>(`
        SELECT count(*)::int AS lines, count(DISTINCT order_id)::int AS orders,
               min(order_date)::text AS first, max(order_date)::text AS last,
               count(DISTINCT org_id)::int AS orgs
          FROM staging.flat_sales`),
    );
    expect(stats).toMatchObject({ orders: 367, first: "2026-01-01", orgs: 1 });
    expect(stats!.lines).toBeGreaterThan(800);
    expect(stats!.last.startsWith("2026-12")).toBe(true);
    expect(await one("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id <> 'org_demo'")).toBe(0);
  });

  it("repeats each order's customer on every line of that order", async () => {
    // One order, one customer: the repeated details agree within an order.
    expect(
      await one(`SELECT count(*)::int AS n FROM (
                   SELECT order_id FROM staging.flat_sales GROUP BY order_id
                   HAVING count(DISTINCT customer_email) > 1) x`),
    ).toBe(0);
  });

  it("has six cells with several products in them (the 1NF problem)", async () => {
    expect(await one("SELECT count(*)::int AS n FROM staging.flat_sales WHERE product_name LIKE '%,%'")).toBe(6);
  });

  it("already shows an update anomaly: Indus Grocers has two cities", async () => {
    const rows = await withDb((db) =>
      db.query<{ customer_name: string; cities: string }>(`
        SELECT customer_name, string_agg(DISTINCT customer_city, ' / ' ORDER BY customer_city) AS cities
          FROM staging.flat_sales GROUP BY customer_name
        HAVING count(DISTINCT customer_city) > 1`),
    );
    expect(rows).toEqual([{ customer_name: "Indus Grocers", cities: "Hyderabad / Karachi" }]);
  });

  it("keeps Rawal Retail and Saffron 1g on one order only (the delete anomaly)", async () => {
    expect(
      await one("SELECT count(DISTINCT order_id)::int AS n FROM staging.flat_sales WHERE customer_name = 'Rawal Retail'"),
    ).toBe(1);
    expect(await one("SELECT count(*)::int AS n FROM staging.flat_sales WHERE product_name = 'Saffron 1g'")).toBe(1);
  });

  it("refuses an order line with no order (the insert anomaly)", async () => {
    await expect(
      withDb((db) =>
        db.query(
          `INSERT INTO staging.flat_sales (row_no, org_id, product_name, product_category, unit_price)
           VALUES (100000, 'org_demo', 'Green Tea 25 bags', 'Beverages', 360.00)`,
        ),
      ),
    ).rejects.toThrow(/null value in column "order_id"/);
  });

  it("shows the oil price rise: old lines keep the old price", async () => {
    const prices = await withDb((db) =>
      db.query<{ unit_price: string }>(
        "SELECT DISTINCT unit_price FROM staging.flat_sales WHERE product_name = 'Cooking Oil 3L' ORDER BY 1",
      ),
    );
    expect(prices.map((p) => p.unit_price)).toEqual(["1890.00", "2090.00"]);
  });
});
