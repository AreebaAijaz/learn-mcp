import { env } from "cloudflare:workers";
import { isDedicatedDatabase, SHARED_DATABASE, type DatabaseBinding } from "./tenant-databases";

/**
 * THE TENANT ROUTER: where a company's data lives (TENANCY.md).
 *
 * The tenant catalog (public.tenants, db/migrations/0008) in the SHARED
 * database has one row per company that is NOT on the shared tier. db.ts reads
 * the caller's row the first time a request touches a database, inside that
 * same transaction on the shared database, under row-level security with the
 * company set, so it can only ever see that one row. A shared company's work
 * then carries on in the same transaction; a dedicated company's moves to its
 * own database. The answer is kept on the request's tenant context, so every
 * later call in the request goes straight to the right database.
 *
 * Tools never see any of this: they hand their tenant context to forTenant().
 */

export type Tier = "shared" | "dedicated";

export interface Placement {
  tier: Tier;
  database: DatabaseBinding;
}

/**
 * The per-request memo of the company's placement. Empty until the request
 * first touches a database. Lives on the request's TenantContext only, never
 * in module state, so it can't outlive the request or reach another company.
 */
export interface PlacementSlot {
  known?: Placement;
}

/** The company's catalog row, read with the company set for row-level security. */
export const CATALOG_SQL = "SELECT tier, hyperdrive_binding FROM public.tenants WHERE org_id = $1";

/** The company's database can't be used: refused, and nothing was read or written. */
export class TenantPlacementError extends Error {
  constructor() {
    super("This company's own database is not set up on this server yet. Ask Stockroom support; no data was read or changed.");
    this.name = "TenantPlacementError";
  }
}

/**
 * Turns the catalog row (or its absence) into a placement. Fails closed: a
 * dedicated row naming a binding outside the allow-list, or one wrangler.jsonc
 * doesn't have, is refused, never sent to the shared database, where that
 * company's data must never be read or written.
 */
export function placementFrom(row: { tier: string; hyperdrive_binding: string | null } | undefined): Placement {
  if (!row || row.tier === "shared") return { tier: "shared", database: SHARED_DATABASE };
  const binding = row.hyperdrive_binding ?? "";
  if (row.tier !== "dedicated" || !isDedicatedDatabase(binding) || !(binding in env)) {
    // Codes only: no company data in the log.
    console.error("tenant placement refused", { tier: row.tier, binding });
    throw new TenantPlacementError();
  }
  return { tier: "dedicated", database: binding };
}

/**
 * Turns a binding name into the connection string Hyperdrive gives the Worker.
 * Only db.ts calls this, so there is one place where a company meets a
 * database connection.
 */
export function connectionStringFor(binding: DatabaseBinding): string {
  const hyperdrive = env[binding] as Hyperdrive | undefined;
  if (!hyperdrive) throw new Error(`The ${binding} binding is missing from wrangler.jsonc.`);
  return hyperdrive.connectionString;
}
