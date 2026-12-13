/** A shared-tier company's data scope, for tests that call forTenant directly. */
export const onShared = (who: { orgId: string }) => ({ orgId: who.orgId, database: "HYPERDRIVE" as const });
