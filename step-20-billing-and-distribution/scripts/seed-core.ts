// Copies the demo company's sales data into another company, so a signed-in
// user sees sample data in their own company. Used by scripts/seed.ts and by
// the tests. It runs no BEGIN or COMMIT itself: the caller decides (the
// script commits, the tests roll back). It MUST run inside a transaction.
//
// Rows keep their IDs: customer 3 in the demo company becomes customer 3 in
// yours. That is allowed because the company is part of every key, so
// (org_demo, 3) and (your org, 3) are different rows.
//
// ROW-LEVEL SECURITY (db/migrations/0007): every business table shows and
// accepts only the company set in app.tenant_id, for the owner role too
// (FORCE). So one INSERT ... SELECT can't read the demo company and write
// yours at once. Each table is copied in two steps inside the caller's
// transaction: read the demo company's rows with the demo company set, then
// write them with your company set. (On Neon the owner role also has
// BYPASSRLS and would see every company anyway; setting the company keeps
// this correct on a database where it doesn't, and is what the Worker does.)

/** The company the migrations load the sample data into. */
export const DEMO_ORG = "org_demo";

export interface SeedClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
}

/** Better Auth organization IDs: letters, digits, '-' and '_'. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Parents before children, so every foreign key finds its row. The table and
// column names are written here, never taken from input, so they are safe to
// put in the SQL text; every VALUE still goes in as a parameter.
const COPIES: Array<[table: string, columns: string]> = [
  ["public.categories", "category_id, name"],
  ["public.customers", "customer_id, name, email, city"],
  // Descriptions and their embeddings too (step 8), so find_products works
  // in a seeded company once the demo company has been embedded.
  ["public.products", "product_id, name, category_id, list_price, description, description_embedding, description_embedding_model"],
  ["public.orders", "order_id, customer_id, order_date"],
  ["public.order_items", "order_id, product_id, quantity, unit_price"],
  // The flat spreadsheet too, so compare_designs works for your company.
  [
    "staging.flat_sales",
    "row_no, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity",
  ],
];

/**
 * Sets the company for the rest of the caller's transaction, exactly as the
 * Worker's forTenant() does, and checks it stuck. Outside a transaction a
 * LOCAL setting ends with its own statement, so the check fails loudly
 * instead of the next query quietly seeing no rows.
 */
async function setTenant(client: SeedClient, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await client.query("SELECT current_setting('app.tenant_id', true) AS tenant");
  if (rows[0]?.tenant !== orgId) {
    throw new Error("copyDemoCompany must run inside a transaction (BEGIN ... COMMIT), so the company setting lasts.");
  }
}

/** Copies every demo row into `orgId`. Returns how many rows each table got. */
export async function copyDemoCompany(client: SeedClient, orgId: string): Promise<Record<string, number>> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID. Use the orgId the whoami tool shows.`);
  if (orgId === DEMO_ORG) throw new Error("That is the demo company itself. Use your own company's orgId.");

  // Never mix sample data into a company that already has data of its own.
  await setTenant(client, orgId);
  const { rows } = await client.query(
    `SELECT (SELECT count(*) FROM public.customers WHERE org_id = $1)
          + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS n`,
    [orgId],
  );
  if (Number(rows[0]?.n) > 0) {
    throw new Error(`Company ${orgId} already has sales data, so nothing was copied.`);
  }

  const counts: Record<string, number> = {};
  for (const [table, columns] of COPIES) {
    // 1. Read: the demo company's rows as JSON text (text, so numbers and
    //    dates pass through untouched, with no float rounding on the way).
    await setTenant(client, DEMO_ORG);
    const read = await client.query(
      `SELECT coalesce(json_agg(t), '[]'::json)::text AS data
         FROM (SELECT ${columns} FROM ${table} WHERE org_id = $1) AS t`,
      [DEMO_ORG],
    );
    // 2. Write: the same rows for your company. json_populate_recordset turns
    //    the JSON back into rows of the table's own types.
    await setTenant(client, orgId);
    const written = await client.query(
      `INSERT INTO ${table} (org_id, ${columns})
       SELECT $1, ${columns} FROM json_populate_recordset(NULL::${table}, $2::json)`,
      [orgId, read.rows[0]?.data ?? "[]"],
    );
    counts[table.replace(/^public\./, "")] = written.rowCount ?? 0;
  }
  return counts;
}
