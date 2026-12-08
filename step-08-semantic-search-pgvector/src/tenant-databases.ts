/**
 * The tenant router's map: which Hyperdrive binding reaches which database.
 * Kept free of Worker-only imports so the operator scripts (Node) can check a
 * binding name against the same list the Worker uses.
 *
 *   - HYPERDRIVE             the shared database (step-08 branch): every
 *                            shared-tier company, behind row-level security,
 *                            and the tenant catalog (public.tenants).
 *   - HYPERDRIVE_ENTERPRISE  a dedicated database for one enterprise company
 *                            (its own free Neon project, TENANCY.md).
 *
 * A dedicated binding is chosen by the catalog row, but only from THIS list:
 * a row naming anything else is refused, so the catalog can never point a
 * company at a binding the code doesn't know. Add a company's binding here and
 * in wrangler.jsonc together.
 */
export const SHARED_DATABASE = "HYPERDRIVE" as const;
export const DEDICATED_DATABASES = ["HYPERDRIVE_ENTERPRISE"] as const;

export type DedicatedDatabase = (typeof DEDICATED_DATABASES)[number];
export type DatabaseBinding = typeof SHARED_DATABASE | DedicatedDatabase;

export function isDedicatedDatabase(name: string): name is DedicatedDatabase {
  return (DEDICATED_DATABASES as readonly string[]).includes(name);
}
