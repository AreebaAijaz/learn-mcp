import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ORG_CLAIM } from "./auth";
import type { PlacementSlot, Tier } from "./tenant-router";

/**
 * The tenant module: the ONE place that decides whose request this is.
 *
 * resolveTenant() runs once per /mcp request, right after the token check in
 * index.ts, and returns a TenantContext that every tool, resource and prompt
 * handler of that request receives. Where each value comes from:
 *
 *   - userId:    the token's `sub`, signed by our auth server.
 *   - orgId:     the token's `org_id`: the company the user picked when they
 *                connected, signed into the token. Never a tool argument,
 *                header or cookie. A token speaks for one company for its
 *                whole life; to work in another, the user connects again.
 *   - role:      NOT from the token. Read from D1's member table on every
 *                request, so a removed member or a demoted admin loses access
 *                on the next call, not when the token expires (lesson 18.14).
 *   - placement: the company's isolation tier (TENANCY.md) and the database
 *                its data lives in. The tenant router (src/tenant-router.ts)
 *                reads it from the catalog on the request's FIRST database
 *                call, inside that call's own transaction, and keeps it here
 *                for the rest of the request; so it is resolved once per
 *                request, and a move between tiers takes effect on the next
 *                one. Tools pass the context to forTenant() and never look at
 *                it; whoami reads the tier with placementOf() (src/db.ts).
 *   - requestId: a fresh random ID, carried into logs and background work.
 *
 * Membership decides WHICH company's data a call may touch; the role decides
 * WHAT the call may do there.
 */

/** The two roles this server knows. */
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** The isolation tiers in TENANCY.md. */
export const TIERS = ["shared", "dedicated"] as const satisfies readonly Tier[];

export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  /** Filled by the tenant router on first use; only db.ts reads or writes it. */
  readonly placement: PlacementSlot;
  readonly requestId: string;
  /** Step 16: the access token's OAuth scopes (what the app was allowed). Set by index.ts. */
  readonly scopes?: readonly string[];
}

/** The claims we need, checked again here even though the signature is valid. */
const ClaimsSchema = z.object({
  sub: z.string().min(1),
  [ORG_CLAIM]: z.string().min(1),
});

export type TenantResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 401 | 403; message: string };

/**
 * Better Auth stores roles as text and allows several, comma-separated
 * ("member,admin"). Its organization plugin also has an "owner" role, which we
 * don't hand out but treat as admin if it ever appears. Anything else is a
 * plain member: unknown roles never grant more.
 */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/**
 * The user's role in the company NOW, read from D1's member table, or null if
 * they are no longer a member. resolveTenant uses it on every request, and
 * background work (queue consumers, step 12) uses it again right before each
 * consequential action, because the user may have been removed or demoted
 * since the request that started the work.
 */
export async function currentRole(db: D1Database, orgId: string, userId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

/**
 * Who may bulk import orders (step 12): admins only. An import writes many
 * orders at once, so it is held to the same bar as the other company-wide
 * changes. The consumer checks this again for every batch.
 */
export function mayImportOrders(role: Role): boolean {
  return role === "admin";
}

/** Resolves the tenant context from VERIFIED token claims. Runs once per /mcp request. */
export async function resolveTenant(db: D1Database, claims: Record<string, unknown>): Promise<TenantResult> {
  const parsed = ClaimsSchema.safeParse(claims);
  if (!parsed.success) {
    // Our server only issues tokens with both claims, so this token is not one
    // we should accept: 401 tells the client to sign in again.
    return { ok: false, status: 401, message: "The access token has no user or company. Disconnect and connect again." };
  }
  const userId = parsed.data.sub;
  const orgId = parsed.data[ORG_CLAIM];

  const role = await currentRole(db, orgId, userId);
  if (role === null) {
    // The token is genuine, but the person is no longer in that company.
    return {
      ok: false,
      status: 403,
      message: "You are no longer a member of the company you connected with. Ask an admin to add you back, or connect again and choose another company.",
    };
  }
  return {
    ok: true,
    tenant: { orgId, userId, role, placement: {}, requestId: crypto.randomUUID() },
  };
}

/**
 * Packs the tenant into the SDK's AuthInfo, which createMcpHandler passes to
 * the server factory for this one request (handler.ts reads it back).
 */
export function toAuthInfo(token: string, claims: Record<string, unknown>, tenant: TenantContext, resource: string): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: scope.split(" ").filter(Boolean),
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    extra: { tenant },
  };
}

/** Reads the tenant back out of AuthInfo. Throws if it's missing, which would be a wiring bug. */
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
  if (!tenant) throw new Error("No tenant for this request: /mcp must run behind the token check in index.ts.");
  return tenant;
}

// --- Tenant-scoped names ----------------------------------------------------------
// Everything the server stores or sends under a name starts with the company,
// built here and nowhere else, so two companies can never share an entry
// (lesson 18.12). Later steps use these for Durable Objects (11), queue
// messages (12), Workflow runs (13), tasks (14) and events (15).

/** A part of a name: no separator, nothing empty, nothing huge. */
const NAME_PART = /^[A-Za-z0-9_.@-]{1,128}$/;

function checkPart(part: string): string {
  if (!NAME_PART.test(part)) {
    throw new Error("A tenant key part must be 1 to 128 letters, digits or _ . @ -, with no ':'.");
  }
  return part;
}

/** A Workers KV key for this company: tenantKey(ctx, "settings") → "org:<orgId>:settings". */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

/** A Durable Object name for this user in this company: "org:<orgId>:user:<userId>". */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${checkPart(ctx.orgId)}:user:${checkPart(ctx.userId)}`;
}

/** A Durable Object name for company-wide state (quotas, settings): "org:<orgId>". */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${checkPart(ctx.orgId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries. The handler
 * that receives it re-checks the user's CURRENT membership and role before
 * each consequential action; the envelope says who started the work, not who
 * may still do it.
 */
export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

/** Zod schema for an envelope read back off a queue or a Workflow's params. */
export const TenantEnvelopeSchema = z
  .object({
    orgId: z.string().regex(NAME_PART),
    userId: z.string().regex(NAME_PART),
    requestId: z.uuid(),
  })
  .strict();

/** The envelope for work started by this request. */
export function envelopeFrom(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/**
 * A Workflow instance ID for one company's run (step 13): "org-<orgId>-run-<runId>".
 * Instance IDs are shared by every company on the Workflow, so the company is
 * part of the name: a run code from another company names a different
 * instance, which this company's tools can never reach. Instance IDs allow
 * only letters, digits, '-' and '_' (no ':'), up to 100 characters.
 */
export function tenantWorkflowId(ctx: Pick<TenantContext, "orgId">, runId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(ctx.orgId)) throw new Error("A Workflow instance ID needs the verified company ID.");
  if (!/^[A-Z0-9]{10}$/.test(runId)) throw new Error("A run ID is 10 capital letters and digits.");
  return `org-${ctx.orgId}-run-${runId}`;
}
