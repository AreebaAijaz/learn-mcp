import type { Db } from "./db";
import { recordOrderEvents } from "./events";
import { MONEY } from "./sales";

// create_order: one order and its lines, written in ONE transaction (the
// caller runs this inside forTenant), so it is saved whole or not at all.
//
// The model names the customer and the products, as a person would; it never
// sends IDs, prices, an order number, a company or a user. Those come from
// the database and from the verified token:
//   - orgId and userId: from the token (server.ts), passed in by the caller;
//   - unit_price: copied from products.list_price INSIDE the insert, so the
//     line keeps the price it sold for even if the catalog changes later;
//   - order_id: the company's next number from public.order_counters.

export interface OrderItemInput {
  /** The product's exact name, any case. */
  product: string;
  quantity: number;
}

export interface NewOrderInput {
  /** The customer's exact name or email, any case. */
  customer: string;
  /** YYYY-MM-DD. */
  orderDate: string;
  items: OrderItemInput[];
  /**
   * Step 11: the UserState draft this order comes from (submit_draft). Stored
   * with the order, so a retried submit finds it instead of saving it again.
   */
  draftId?: string;
  /** Step 12: the bulk import this order comes from (orders.import_id). */
  importId?: string;
}

export interface CreatedOrder {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: Array<{ product: string; quantity: number; unit_price: string; line_total: string }>;
  total: string;
}

/**
 * The input names something that isn't there (or names it ambiguously). It is
 * a recoverable error: nothing was written, and the message says what to do.
 * The message is the same whether a name doesn't exist or belongs to another
 * company, because the queries can only ever see the caller's company.
 */
export class OrderInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderInputError";
  }
}

/** Creates one order for `orgId`, recorded as made by `userId`. Must run inside a transaction. */
export async function createOrder(db: Db, orgId: string, userId: string, input: NewOrderInput): Promise<CreatedOrder> {
  // 1. The customer, by exact name or email, in this company only.
  const customers = await db.query<{ customer_id: string; name: string; city: string }>(
    `SELECT customer_id::text, name, city
       FROM customers
      WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2))
      ORDER BY customer_id
      LIMIT 2`,
    [orgId, input.customer],
  );
  if (customers.length === 0) {
    throw new OrderInputError(
      `No customer named "${input.customer}" was found. Nothing was saved. Use the customer's exact name or email; get_sales_summary with group_by "customer" lists the customers' names.`,
    );
  }
  if (customers.length > 1) {
    throw new OrderInputError(
      `More than one customer matches "${input.customer}". Nothing was saved. Use the customer's email instead.`,
    );
  }
  const customer = customers[0]!;

  // 2. Every product, by exact name, in this company only. WITH ORDINALITY
  //    keeps the order the user gave, so errors and lines come back in it.
  const names = input.items.map((i) => i.product);
  const matches = await db.query<{ wanted: string; product_id: string | null; matches: number }>(
    `SELECT w.name AS wanted,
            min(p.product_id)::text AS product_id,
            count(p.product_id)::int AS matches
       FROM unnest($2::text[]) WITH ORDINALITY AS w (name, n)
       LEFT JOIN products p ON p.org_id = $1 AND lower(p.name) = lower(w.name)
      GROUP BY w.name, w.n
      ORDER BY w.n`,
    [orgId, names],
  );
  const missing = matches.filter((m) => m.matches === 0).map((m) => `"${m.wanted}"`);
  if (missing.length > 0) {
    throw new OrderInputError(
      `No product named ${missing.join(", ")} was found. Nothing was saved. Use each product's exact name; get_sales_summary with group_by "product" lists the products' names.`,
    );
  }
  const ambiguous = matches.filter((m) => m.matches > 1).map((m) => `"${m.wanted}"`);
  if (ambiguous.length > 0) {
    throw new OrderInputError(
      `More than one product matches ${ambiguous.join(", ")} when case is ignored. Nothing was saved. Type the name with its exact capitals.`,
    );
  }
  const productIds = matches.map((m) => m.product_id!);
  // The input schema refuses the same name twice, but two spellings ("Sugar
  // 1kg", "SUGAR 1KG") reach the same product; one line per product is the key.
  if (new Set(productIds).size !== productIds.length) {
    throw new OrderInputError("The same product is listed twice. Nothing was saved. Put it on one line with the total quantity.");
  }

  // 3. The company's next order number. The first time, start after the
  //    highest number the company already has; after that, add one. The row
  //    stays locked until COMMIT, so a second order at the same moment waits.
  const [counter] = await db.query<{ last_number: string }>(
    `INSERT INTO order_counters AS c (org_id, last_number)
     VALUES ($1, (SELECT coalesce(max(substring(order_id FROM 4)::bigint), 0) + 1 FROM orders WHERE org_id = $1))
     ON CONFLICT (org_id) DO UPDATE
       SET last_number = greatest(c.last_number, excluded.last_number - 1) + 1
     RETURNING last_number::text`,
    [orgId],
  );
  const orderId = `SO-${counter!.last_number}`;

  // 4. The order, then its lines. unit_price is copied from the product in the
  //    same statement that writes the line, so no later price change can slip
  //    in between reading the price and saving it.
  await db.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date, created_by, draft_id, import_id)
     VALUES ($1, $2, $3::bigint, $4::date, $5, $6::uuid, $7::uuid)`,
    [orgId, orderId, customer.customer_id, input.orderDate, userId, input.draftId ?? null, input.importId ?? null],
  );
  const inserted = await db.query<{ product_id: string }>(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, p.product_id, x.quantity, p.list_price
       FROM unnest($3::bigint[], $4::int[]) AS x (product_id, quantity)
       JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
     RETURNING product_id::text`,
    [orgId, orderId, productIds, input.items.map((i) => i.quantity)],
  );
  if (inserted.length !== input.items.length) {
    // A product vanished between step 2 and here. Throwing rolls back the
    // order header too, so no order is left without its lines.
    throw new OrderInputError("A product changed while the order was being saved. Nothing was saved. Try the same call again.");
  }

  // 5. What was saved, read back from the database, money as text.
  const lines = await db.query<{ product: string; quantity: number; unit_price: string; line_total: string }>(
    `SELECT p.name AS product, i.quantity, i.unit_price::text AS unit_price,
            ${MONEY("i.quantity * i.unit_price")} AS line_total
       FROM order_items i
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN unnest($3::bigint[]) WITH ORDINALITY AS w (product_id, n) ON w.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = $2
      ORDER BY w.n`,
    [orgId, orderId, productIds],
  );
  const [order] = await db.query<{ order_date: string; total: string }>(
    `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
            ${MONEY("sum(i.quantity * i.unit_price)")} AS total
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_id = $2
      GROUP BY o.order_date`,
    [orgId, orderId],
  );
  const created = { order_id: orderId, order_date: order!.order_date, customer: customer.name, city: customer.city, lines, total: order!.total };

  // 6. Step 15: the events this order causes (order.created, and
  //    sales.threshold_reached if it crossed the month's threshold), written
  //    to the outbox IN THIS SAME TRANSACTION. If anything above or below
  //    throws, the events roll back with the order; if the order commits, its
  //    events are certain to be published (src/event-publisher.ts).
  await recordOrderEvents(db, orgId, created);
  return created;
}

/**
 * The order already saved from this draft, if any (step 11). Must run inside
 * the caller's transaction, so row-level security limits it to the caller's
 * company, and the org_id filter says the same thing explicitly.
 */
export async function findOrderForDraft(db: Db, orgId: string, draftId: string): Promise<CreatedOrder | null> {
  const [found] = await db.query<{ order_id: string }>(
    `SELECT order_id FROM orders WHERE org_id = $1 AND draft_id = $2::uuid`,
    [orgId, draftId],
  );
  return found ? readOrder(db, orgId, found.order_id) : null;
}

/** One saved order and its lines, read back with money as text. */
async function readOrder(db: Db, orgId: string, orderId: string): Promise<CreatedOrder> {
  const [order] = await db.query<{ order_date: string; customer: string; city: string; total: string }>(
    `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer, c.city,
            ${MONEY("sum(i.quantity * i.unit_price)")} AS total
       FROM orders o
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_id = $2
      GROUP BY o.order_date, c.name, c.city`,
    [orgId, orderId],
  );
  const lines = await db.query<{ product: string; quantity: number; unit_price: string; line_total: string }>(
    `SELECT p.name AS product, i.quantity, i.unit_price::text AS unit_price,
            ${MONEY("i.quantity * i.unit_price")} AS line_total
       FROM order_items i
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = $2
      ORDER BY p.name`,
    [orgId, orderId],
  );
  return { order_id: orderId, order_date: order!.order_date, customer: order!.customer, city: order!.city, lines, total: order!.total };
}
