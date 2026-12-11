// The logic behind `npm run tenant:set`: puts a company on a tier in the
// tenant catalog (public.tenants, db/migrations/0008), run by the operator as
// the OWNER role on the SHARED database. Kept free of Node-only APIs so the
// tests can run it.
import { isDedicatedDatabase, SHARED_DATABASE } from "../src/tenant-databases.ts";

export interface TenantClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Every table that holds a company's business rows in the shared database. */
const BUSINESS_TABLES = [
  "public.orders",
  "public.order_items",
  "public.customers",
  "public.products",
  "public.categories",
  "staging.flat_sales",
] as const;

/**
 * Sets `orgId`'s tier. Must run inside the caller's transaction.
 *
 *   - dedicated: needs a binding from src/tenant-databases.ts. Refused if the
 *     company already has rows in the shared tables, because the router would
 *     stop showing them and they'd be stranded there. Copying a company's data
 *     between databases is a separate, deliberate job.
 *   - shared: removes the row (no row means shared).
 */
export async function setTenantTier(
  client: TenantClient,
  orgId: string,
  tier: "shared" | "dedicated",
  binding?: string,
): Promise<string> {
  if (!ORG_ID.test(orgId)) throw new Error("--org must be a company ID (letters, digits, - and _).");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  if (tier === "shared") {
    if (binding) throw new Error("A shared-tier company has no --database.");
    await client.query("DELETE FROM public.tenants WHERE org_id = $1", [orgId]);
    return `${orgId} is on the shared tier (${SHARED_DATABASE}).`;
  }

  if (!binding || !isDedicatedDatabase(binding)) {
    throw new Error(`--database must be one of the dedicated bindings in src/tenant-databases.ts, not "${binding ?? ""}".`);
  }
  for (const table of BUSINESS_TABLES) {
    // The table names are written above, never taken from input.
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
    if (Number(rows[0]?.n) > 0) {
      throw new Error(`${orgId} already has rows in ${table} in the shared database. Move its data first; nothing was changed.`);
    }
  }
  await client.query(
    `INSERT INTO public.tenants (org_id, tier, hyperdrive_binding) VALUES ($1, 'dedicated', $2)
     ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', hyperdrive_binding = EXCLUDED.hyperdrive_binding`,
    [orgId, binding],
  );
  return `${orgId} is on the dedicated tier (${binding}).`;
}
