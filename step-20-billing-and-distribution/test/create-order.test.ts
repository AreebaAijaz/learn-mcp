import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { callTool, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwner } from "./helpers/owner";
import { onShared } from "./helpers/tenants";

// create_order, called over MCP through the Worker as the connector role, with
// what it wrote checked as the owner. Each company here is new, so the orders
// created don't change the numbers other test files expect.

let writer: Connection; // the demo data, and creates the orders below
let other: Connection; // another company with a customer only it has
let empty: Connection; // no data at all

beforeAll(async () => {
  writer = await connectNewUser("Order Writer");
  other = await connectNewUser("Other Company Admin");
  empty = await connectNewUser("Empty Writer");
  await seedCompany(writer.orgId);
  await seedCompany(other.orgId);
  await asOwner(
    "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Only Other Co', 'buyer@onlyother.pk', 'Quetta')",
    [other.orgId],
  );
});

const today = () => new Date().toISOString().slice(0, 10);

// `any` because these are raw JSON results off the wire; the tests check their shape.
async function created(who: Connection, args: Record<string, unknown>): Promise<any> {
  const message = await callTool(who, "create_order", args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, message.result.content?.[0]?.text).toBe(false);
  return message.result.structuredContent;
}

/** How many orders a company has, and its highest order number, read as the owner. */
async function orderState(orgId: string): Promise<{ orders: number; top: number }> {
  const [row] = await asOwner<{ orders: number; top: string }>(
    "SELECT count(*)::int AS orders, coalesce(max(substring(order_id FROM 4)::bigint), 0)::text AS top FROM orders WHERE org_id = $1",
    [orgId],
  );
  return { orders: row!.orders, top: Number(row!.top) };
}

async function listPrice(orgId: string, product: string): Promise<string> {
  const [row] = await asOwner<{ p: string }>("SELECT list_price::text AS p FROM products WHERE org_id = $1 AND name = $2", [
    orgId,
    product,
  ]);
  return row!.p;
}

const SUGAR = "Sugar 1kg";
const OIL = "Cooking Oil 3L";

describe("create_order", () => {
  it("saves the order and its lines at today's list prices, with the next order number", async () => {
    const before = await orderState(writer.orgId);
    const sugar = await listPrice(writer.orgId, SUGAR);
    const oil = await listPrice(writer.orgId, OIL);

    // Names in any case: the model types what the user said.
    const order = await created(writer, {
      customer: "rawal retail",
      items: [
        { product: "SUGAR 1KG", quantity: 3 },
        { product: OIL, quantity: 2 },
      ],
    });

    expect(order.order_id).toBe(`SO-${before.top + 1}`);
    expect(order.order_date).toBe(today());
    expect(order.customer).toBe("Rawal Retail");
    expect(order.lines).toEqual([
      { product: SUGAR, quantity: 3, unit_price: sugar, line_total: (Number(sugar) * 3).toFixed(2) },
      { product: OIL, quantity: 2, unit_price: oil, line_total: (Number(oil) * 2).toFixed(2) },
    ]);
    expect(order.total).toBe((Number(sugar) * 3 + Number(oil) * 2).toFixed(2));
    expect(await orderState(writer.orgId)).toEqual({ orders: before.orders + 1, top: before.top + 1 });
  });

  it("records the creating user from the verified token, and refuses a user or company in the input", async () => {
    const order = await created(writer, { customer: "Indus Grocers", items: [{ product: SUGAR, quantity: 1 }] });
    const [row] = await asOwner<{ created_by: string | null }>(
      "SELECT created_by FROM orders WHERE org_id = $1 AND order_id = $2",
      [writer.orgId, order.order_id],
    );
    expect(row!.created_by).toBe(writer.userId);

    // Imported orders have no creator.
    const [demo] = await asOwner<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE org_id = 'org_demo' AND created_by IS NOT NULL",
    );
    expect(demo!.n).toBe(0);

    // There is no field for a user or a company, and extra fields are refused,
    // so a call can't record an order as someone else or for another company.
    const base = { customer: "Indus Grocers", items: [{ product: SUGAR, quantity: 1 }] };
    expect(errorText(await callTool(writer, "create_order", { ...base, created_by: other.userId }))).toMatch(/created_by/);
    expect(errorText(await callTool(writer, "create_order", { ...base, user_id: other.userId }))).toMatch(/user_id/);
    expect(errorText(await callTool(writer, "create_order", { ...base, org_id: other.orgId }))).toMatch(/org_id/);
  });

  it("keeps the price an order sold at when the list price changes later", async () => {
    const before = await listPrice(writer.orgId, OIL);
    const order = await created(writer, { customer: "Karachi Foods", items: [{ product: OIL, quantity: 1 }] });
    await asOwner("UPDATE products SET list_price = list_price + 100 WHERE org_id = $1 AND name = $2", [writer.orgId, OIL]);

    const [line] = await asOwner<{ unit_price: string }>(
      `SELECT i.unit_price::text AS unit_price FROM order_items i
         JOIN products p USING (org_id, product_id)
        WHERE i.org_id = $1 AND i.order_id = $2 AND p.name = $3`,
      [writer.orgId, order.order_id, OIL],
    );
    expect(line!.unit_price).toBe(before);
    // The next order gets the new price.
    const next = await created(writer, { customer: "Karachi Foods", items: [{ product: OIL, quantity: 1 }] });
    expect(next.lines[0].unit_price).toBe((Number(before) + 100).toFixed(2));
  });

  it("accepts a customer's email and a past order date", async () => {
    const order = await created(writer, {
      customer: "HELLO@indusgrocers.pk",
      order_date: "2026-11-15",
      items: [{ product: SUGAR, quantity: 4 }],
    });
    expect(order.customer).toBe("Indus Grocers");
    expect(order.order_date).toBe("2026-11-15");
  });

  it("gives five orders made at the same moment five different, consecutive numbers", async () => {
    const before = await orderState(writer.orgId);
    const orders = await Promise.all(
      Array.from({ length: 5 }, () => created(writer, { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] })),
    );
    const numbers = orders.map((o) => Number(String(o.order_id).slice(3))).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5].map((n) => before.top + n));
  });

  it("numbers each company's orders on its own", async () => {
    const otherBefore = await orderState(other.orgId);
    const order = await created(other, { customer: "Only Other Co", items: [{ product: SUGAR, quantity: 1 }] });
    // other's next number follows other's own orders, whatever writer has made.
    expect(order.order_id).toBe(`SO-${otherBefore.top + 1}`);
  });

  it("says a name is not found, saves nothing and uses no order number", async () => {
    const before = await orderState(writer.orgId);
    expect(errorText(await callTool(writer, "create_order", { customer: "Nobody Ltd", items: [{ product: SUGAR, quantity: 1 }] }))).toContain(
      'No customer named "Nobody Ltd" was found. Nothing was saved.',
    );
    // The first product is real, the second isn't: no part of the order is saved.
    expect(
      errorText(
        await callTool(writer, "create_order", {
          customer: "Rawal Retail",
          items: [
            { product: SUGAR, quantity: 1 },
            { product: "Moon Cheese", quantity: 1 },
          ],
        }),
      ),
    ).toContain('No product named "Moon Cheese" was found. Nothing was saved.');
    expect(await orderState(writer.orgId)).toEqual(before);
    // The counter didn't move either: the next order takes the very next number.
    const next = await created(writer, { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] });
    expect(next.order_id).toBe(`SO-${before.top + 1}`);
  });

  it("answers another company's customer exactly like a customer that doesn't exist", async () => {
    const theirs = errorText(await callTool(writer, "create_order", { customer: "Only Other Co", items: [{ product: SUGAR, quantity: 1 }] }));
    const nobody = errorText(await callTool(writer, "create_order", { customer: "Nobody Else Co", items: [{ product: SUGAR, quantity: 1 }] }));
    expect(theirs.replace("Only Other Co", "X")).toBe(nobody.replace("Nobody Else Co", "X"));
    const [count] = await asOwner<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND customer_id = (SELECT customer_id FROM customers WHERE org_id = $2 AND name = 'Only Other Co')", [writer.orgId, other.orgId]);
    expect(count!.n).toBe(0);
  });

  it("refuses bad input with a message that says how to fix it, before touching the database", async () => {
    const call = (args: Record<string, unknown>) => callTool(writer, "create_order", { customer: "Rawal Retail", ...args });
    expect(errorText(await call({ items: [] }))).toContain("at least one product");
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 0 }] }))).toContain("quantity must be at least 1");
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 2.5 }] }))).toContain("whole number");
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 1 }, { product: "sugar 1KG", quantity: 2 }] }))).toContain(
      "same product twice",
    );
    // The price always comes from the catalog; a price in the input is refused.
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 1, unit_price: 1 }] }))).toMatch(/unit_price/);
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 1 }], order_date: "2999-01-01" }))).toContain("in the future");
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 1 }], order_date: "1999-12-31" }))).toContain("before 2000-01-01");
    expect(errorText(await call({ items: [{ product: SUGAR, quantity: 1 }], order_date: "yesterday" }))).toContain("order_date must be a date");
  });

  it("says plainly that a company with no customers has nothing to order for", async () => {
    expect(errorText(await callTool(empty, "create_order", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] }))).toContain(
      "No customer named",
    );
    expect((await orderState(empty.orgId)).orders).toBe(0);
  });

  it("is listed as adding data, not read-only, not destructive, not idempotent, with no user or company input", async () => {
    const message = await rpc(writer, "tools/list");
    const tool = message.result.tools.find((t: { name: string }) => t.name === "create_order");
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["customer", "items", "order_date"]);
  });
});

describe("forTenant, for a write", () => {
  it("rolls back every statement when the work fails partway, so no order is left without its lines", async () => {
    const before = await orderState(writer.orgId);
    const [customer] = await asOwner<{ id: string }>(
      "SELECT customer_id::text AS id FROM customers WHERE org_id = $1 AND name = 'Rawal Retail'",
      [writer.orgId],
    );
    // As the connector role, through Hyperdrive: write an order header, then fail
    // before its lines. The header must not survive.
    await expect(
      forTenant(onShared(writer), async (db) => {
        await db.query(
          "INSERT INTO orders (org_id, order_id, customer_id, order_date, created_by) VALUES ($1, 'SO-99999999', $2::bigint, DATE '2026-12-01', $3)",
          [writer.orgId, customer!.id, writer.userId],
        );
        throw new Error("the lines failed");
      }),
    ).rejects.toThrow("the lines failed");
    const [row] = await asOwner<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = 'SO-99999999'", [
      writer.orgId,
    ]);
    expect(row!.n).toBe(0);
    expect(await orderState(writer.orgId)).toEqual(before);
  });
});
