import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { answerQuestion, QUESTION_NAMES, type QuestionName, type QuestionOptions, type Row } from "../src/sales";

// Each of the ten questions, run on the demo company's data as the migrations
// load it, against numbers worked out in advance. The data is built by fixed
// rules (no random()), so the numbers are the same on every database.
// Cross-checks below make sure the numbers agree with each other: the months,
// categories and weekdays all add up to the same year.

const ask = (question: QuestionName, options: Partial<QuestionOptions> = {}, orgId = "org_demo"): Promise<Row[]> =>
  forTenant({ orgId, database: "HYPERDRIVE" }, (db) => answerQuestion(db, orgId, question, { limit: 10, ...options }), { readOnly: true });

const YEAR_REVENUE = "4329305.00";
const YEAR_ORDERS = 367;
const total = (rows: Row[], column: string) => rows.reduce((sum, r) => sum + Number(r[column]), 0).toFixed(2);

describe("the ten business questions, on the demo company", () => {
  it("covers exactly these ten questions", () => {
    expect(QUESTION_NAMES).toEqual([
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
    ]);
  });

  it("monthly_revenue: twelve months that add up to the year", async () => {
    const rows = await ask("monthly_revenue");
    expect(rows).toEqual([
      { month: "2026-01", orders: 31, revenue: "407615.00" },
      { month: "2026-02", orders: 29, revenue: "296760.00" },
      { month: "2026-03", orders: 31, revenue: "365135.00" },
      { month: "2026-04", orders: 30, revenue: "324135.00" },
      { month: "2026-05", orders: 31, revenue: "387940.00" },
      { month: "2026-06", orders: 31, revenue: "387130.00" },
      { month: "2026-07", orders: 31, revenue: "346525.00" },
      { month: "2026-08", orders: 31, revenue: "340735.00" },
      { month: "2026-09", orders: 30, revenue: "332710.00" },
      { month: "2026-10", orders: 31, revenue: "386050.00" },
      { month: "2026-11", orders: 31, revenue: "433090.00" },
      { month: "2026-12", orders: 30, revenue: "321480.00" },
    ]);
    expect(total(rows, "revenue")).toBe(YEAR_REVENUE);
    expect(rows.reduce((n, r) => n + Number(r.orders), 0)).toBe(YEAR_ORDERS);
  });

  it("monthly_revenue: from and to limit the range, both ends included", async () => {
    expect(await ask("monthly_revenue", { from: "2026-03-01", to: "2026-03-31" })).toEqual([
      { month: "2026-03", orders: 31, revenue: "365135.00" },
    ]);
  });

  it("top_products: by revenue, cut to the limit", async () => {
    expect(await ask("top_products", { limit: 5 })).toEqual([
      { product: "Basmati Rice 5kg", category: "Grocery", units: 425, revenue: "1041250.00" },
      { product: "Cooking Oil 3L", category: "Grocery", units: 426, revenue: "846940.00" },
      { product: "Black Tea 950g", category: "Beverages", units: 425, revenue: "701250.00" },
      { product: "Laundry Detergent 2kg", category: "Household", units: 438, revenue: "503700.00" },
      { product: "Mineral Water 1.5L x6", category: "Beverages", units: 412, revenue: "222480.00" },
    ]);
    expect(await ask("top_products", { limit: 50 })).toHaveLength(14);
  });

  it("top_customers: by revenue, with Indus Grocers in its one city, Karachi", async () => {
    expect(await ask("top_customers", { limit: 5 })).toEqual([
      { customer: "Gulberg Grocers", city: "Lahore", orders: 33, revenue: "440105.00" },
      { customer: "Indus Grocers", city: "Karachi", orders: 33, revenue: "423055.00" },
      { customer: "Lahore Mart", city: "Lahore", orders: 34, revenue: "421565.00" },
      { customer: "Faisal Traders", city: "Faisalabad", orders: 34, revenue: "415455.00" },
      { customer: "Multan Corner Shop", city: "Multan", orders: 33, revenue: "410790.00" },
    ]);
  });

  it("revenue_by_category: six categories that add up to the year", async () => {
    const rows = await ask("revenue_by_category");
    expect(rows).toEqual([
      { category: "Grocery", products: 4, units: 1705, revenue: "2117465.00", percent_of_revenue: "48.9" },
      { category: "Beverages", products: 3, units: 1286, revenue: "1067410.00", percent_of_revenue: "24.7" },
      { category: "Household", products: 2, units: 853, revenue: "690450.00", percent_of_revenue: "15.9" },
      { category: "Snacks", products: 2, units: 839, revenue: "242760.00", percent_of_revenue: "5.6" },
      { category: "Dairy", products: 2, units: 887, revenue: "207620.00", percent_of_revenue: "4.8" },
      { category: "Spices", products: 1, units: 3, revenue: "3600.00", percent_of_revenue: "0.1" },
    ]);
    expect(total(rows, "revenue")).toBe(YEAR_REVENUE);
  });

  it("revenue_by_city: nine cities, twelve customers", async () => {
    const rows = await ask("revenue_by_city");
    expect(rows).toEqual([
      { city: "Karachi", customers: 3, orders: 100, revenue: "1172895.00" },
      { city: "Lahore", customers: 2, orders: 67, revenue: "861670.00" },
      { city: "Faisalabad", customers: 1, orders: 34, revenue: "415455.00" },
      { city: "Multan", customers: 1, orders: 33, revenue: "410790.00" },
      { city: "Sialkot", customers: 1, orders: 33, revenue: "371905.00" },
      { city: "Quetta", customers: 1, orders: 33, revenue: "368790.00" },
      { city: "Islamabad", customers: 1, orders: 34, revenue: "368375.00" },
      { city: "Peshawar", customers: 1, orders: 32, revenue: "354175.00" },
      { city: "Rawalpindi", customers: 1, orders: 1, revenue: "5250.00" },
    ]);
    expect(total(rows, "revenue")).toBe(YEAR_REVENUE);
    expect(rows.reduce((n, r) => n + Number(r.customers), 0)).toBe(12);
  });

  it("average_order_value: one row with the average, smallest and largest order", async () => {
    expect(await ask("average_order_value")).toEqual([
      { orders: 367, revenue: YEAR_REVENUE, average_order_value: "11796.47", smallest_order: "150.00", largest_order: "40260.00" },
    ]);
  });

  it("customer_last_order: oldest last order first, days counted to the latest order", async () => {
    expect(await ask("customer_last_order", { limit: 5 })).toEqual([
      { customer: "Rawal Retail", city: "Rawalpindi", orders: 1, last_order: "2026-11-14", days_since_last_order: 46 },
      { customer: "Sialkot Wholesale", city: "Sialkot", orders: 33, last_order: "2026-12-20", days_since_last_order: 10 },
      { customer: "Peshawar Bazaar Co", city: "Peshawar", orders: 32, last_order: "2026-12-21", days_since_last_order: 9 },
      { customer: "Karachi Foods", city: "Karachi", orders: 33, last_order: "2026-12-22", days_since_last_order: 8 },
      { customer: "Multan Corner Shop", city: "Multan", orders: 33, last_order: "2026-12-23", days_since_last_order: 7 },
    ]);
  });

  it("customer_last_order: a customer with no order in the range comes first, with no date", async () => {
    const [first] = await ask("customer_last_order", { from: "2026-01-01", to: "2026-06-30", limit: 1 });
    expect(first).toEqual({ customer: "Rawal Retail", city: "Rawalpindi", orders: 0, last_order: null, days_since_last_order: null });
  });

  it("products_not_sold: nothing over the year, but Saffron in the first half", async () => {
    expect(await ask("products_not_sold")).toEqual([]);
    expect(await ask("products_not_sold", { from: "2026-01-01", to: "2026-06-30" })).toEqual([
      { product: "Saffron 1g", category: "Spices", list_price: "1200.00" },
    ]);
  });

  it("price_changes: cooking oil, 36 lines sold before the July price rise", async () => {
    expect(await ask("price_changes")).toEqual([
      { product: "Cooking Oil 3L", list_price: "2090.00", prices_sold_at: "1890.00, 2090.00", lines_not_at_list_price: 36 },
    ]);
    // After the rise, every line sold at today's price.
    expect(await ask("price_changes", { from: "2026-07-01" })).toEqual([]);
  });

  it("busiest_weekdays: Monday to Sunday, adding up to the year", async () => {
    const rows = await ask("busiest_weekdays");
    expect(rows).toEqual([
      { weekday: "Monday", orders: 51, revenue: "592420.00" },
      { weekday: "Tuesday", orders: 51, revenue: "631005.00" },
      { weekday: "Wednesday", orders: 53, revenue: "623710.00" },
      { weekday: "Thursday", orders: 53, revenue: "616795.00" },
      { weekday: "Friday", orders: 54, revenue: "624040.00" },
      { weekday: "Saturday", orders: 52, revenue: "642590.00" },
      { weekday: "Sunday", orders: 53, revenue: "598745.00" },
    ]);
    expect(total(rows, "revenue")).toBe(YEAR_REVENUE);
  });

  it("returns money and dates as plain strings, never Date objects or floats", async () => {
    const [row] = await ask("customer_last_order", { limit: 1 });
    expect(typeof row!.last_order).toBe("string");
    const [money] = await ask("average_order_value");
    expect(typeof money!.average_order_value).toBe("string");
  });
});

describe("every question reads one company only", () => {
  it("answers nothing for a company with no data", async () => {
    for (const question of QUESTION_NAMES) {
      const rows = await ask(question, {}, "org_with_no_data");
      if (question === "average_order_value") {
        // An aggregate over no rows is still one row: zero orders, no amounts.
        expect(rows).toEqual([{ orders: 0, revenue: null, average_order_value: null, smallest_order: null, largest_order: null }]);
      } else {
        expect(rows, question).toEqual([]);
      }
    }
    // Ten questions, each its own connection and transaction to Neon: on a
    // slow or just-woken branch that takes longer than the 30-second default.
  }, 120_000);
});
