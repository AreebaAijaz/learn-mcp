import { setTenantTier } from "../../scripts/tenant-core";
import { asOwnerFor } from "./owner";

/**
 * Puts a company on a tier the way `npm run tenant:set` does: the operator
 * script's own code, as the owner role on the shared database's catalog.
 */
export async function putOnTier(orgId: string, tier: "shared" | "dedicated", binding?: string): Promise<void> {
  await asOwnerFor(orgId, (q) => setTenantTier({ query: async (t, v) => ({ rows: await q(t, v) }) }, orgId, tier, binding));
}

/** How many orders a company has in one database, counted by the owner. */
export const countOrders = (orgId: string, database: "shared" | "enterprise") =>
  asOwnerFor(orgId, async (q) => Number((await q("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0].n), database);

/** A shared-tier company's data scope, for tests that call forTenant directly. */
export const onShared = (who: { orgId: string }) => ({ orgId: who.orgId, database: "HYPERDRIVE" as const });
