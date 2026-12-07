// Copies the demo company's sales data into another company, so a signed-in
// user sees sample data in their own company. Used by scripts/seed.ts and by
// the tests. It runs no BEGIN or COMMIT itself: the caller decides (the
// script commits, the tests roll back).
//
// Rows keep their IDs: customer 3 in the demo company becomes customer 3 in
// yours. That is allowed because the company is part of every key, so
// (org_demo, 3) and (your org, 3) are different rows.

/** The company the migrations load the sample data into. */
export const DEMO_ORG = "org_demo";

export interface SeedClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
}

/** Better Auth organization IDs: letters, digits, '-' and '_'. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Parents before children, so every foreign key finds its row.
const COPIES: Array<[table: string, sql: string]> = [
  ["categories", `INSERT INTO public.categories (org_id, category_id, name)
                  SELECT $1, category_id, name FROM public.categories WHERE org_id = $2`],
  ["customers", `INSERT INTO public.customers (org_id, customer_id, name, email, city)
                 SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = $2`],
  ["products", `INSERT INTO public.products (org_id, product_id, name, category_id, list_price)
                SELECT $1, product_id, name, category_id, list_price FROM public.products WHERE org_id = $2`],
  ["orders", `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
              SELECT $1, order_id, customer_id, order_date FROM public.orders WHERE org_id = $2`],
  ["order_items", `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
                   SELECT $1, order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $2`],
  // The flat spreadsheet too, so compare_designs works for your company.
  ["staging.flat_sales", `INSERT INTO staging.flat_sales (row_no, org_id, order_id, order_date, customer_name, customer_email,
                            customer_city, product_name, product_category, unit_price, quantity)
                          SELECT row_no, $1, order_id, order_date, customer_name, customer_email,
                                 customer_city, product_name, product_category, unit_price, quantity
                            FROM staging.flat_sales WHERE org_id = $2`],
];

/** Copies every demo row into `orgId`. Returns how many rows each table got. */
export async function copyDemoCompany(client: SeedClient, orgId: string): Promise<Record<string, number>> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID. Use the orgId the whoami tool shows.`);
  if (orgId === DEMO_ORG) throw new Error("That is the demo company itself. Use your own company's orgId.");

  // Never mix sample data into a company that already has data of its own.
  const { rows } = await client.query(
    `SELECT (SELECT count(*) FROM public.customers WHERE org_id = $1)
          + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS n`,
    [orgId],
  );
  if (Number(rows[0]?.n) > 0) {
    throw new Error(`Company ${orgId} already has sales data, so nothing was copied.`);
  }

  const counts: Record<string, number> = {};
  for (const [table, sql] of COPIES) {
    counts[table] = (await client.query(sql, [orgId, DEMO_ORG])).rowCount ?? 0;
  }
  return counts;
}
