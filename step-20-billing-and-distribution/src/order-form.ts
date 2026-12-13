import type { Db } from "./db";

// open_order_form: the choices the OrderForm widget offers. The form lets a
// person pick a customer and products instead of typing exact names, then
// calls create_order itself (through the host). As everywhere, $1 is the
// company from the verified token, and the caller runs this inside forTenant,
// so row-level security shows only that company's rows too.

/** At most this many customers and products are sent to the form, to keep the payload small. */
export const FORM_CHOICE_LIMIT = 300;

export interface FormChoices {
  customers: Array<{ name: string; email: string; city: string }>;
  products: Array<{ name: string; category: string; list_price: string }>;
  /** True if the company has more customers or products than were sent. */
  truncated: boolean;
}

/** The caller's company's customers and products, alphabetical, capped at `limit` each. */
export async function orderFormChoices(db: Db, orgId: string, limit = FORM_CHOICE_LIMIT): Promise<FormChoices> {
  // One extra row says whether the list was cut, without a count query.
  const customers = await db.query<{ name: string; email: string; city: string }>(
    `SELECT name, email, city
       FROM customers
      WHERE org_id = $1
      ORDER BY lower(name), email
      LIMIT $2`,
    [orgId, limit + 1],
  );
  const products = await db.query<{ name: string; category: string; list_price: string }>(
    `SELECT p.name, c.name AS category, p.list_price::text AS list_price
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
      ORDER BY lower(p.name)
      LIMIT $2`,
    [orgId, limit + 1],
  );
  return {
    customers: customers.slice(0, limit),
    products: products.slice(0, limit),
    truncated: customers.length > limit || products.length > limit,
  };
}
