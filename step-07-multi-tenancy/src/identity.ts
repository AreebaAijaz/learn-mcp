import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ORG_CLAIM } from "./auth";

/**
 * Who is calling: turns a VERIFIED access token into the identity every tool
 * handler uses.
 *
 * Where each value comes from:
 *   - userId: the token's `sub`, signed by our auth server.
 *   - orgId:  the token's `org_id`: the company chosen at connect time,
 *             signed into the token. Never a tool argument, header or cookie,
 *             and there is no "switch company" tool: to act for another
 *             company, the user connects again.
 *   - role:   NOT from the token. Looked up in D1's member table on every
 *             request, so removing or demoting someone takes effect on their
 *             next call, not when their token expires.
 */

/** The two roles this server knows (choice 2). */
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
}

/** The claims we need, checked again here even though the signature is valid. */
const ClaimsSchema = z.object({
  sub: z.string().min(1),
  [ORG_CLAIM]: z.string().min(1),
});

export type IdentityResult =
  | { ok: true; identity: Identity }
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

/** Resolves the caller from verified token claims. Runs once per /mcp request. */
export async function resolveIdentity(db: D1Database, claims: Record<string, unknown>): Promise<IdentityResult> {
  const parsed = ClaimsSchema.safeParse(claims);
  if (!parsed.success) {
    // Our server only issues tokens with both claims, so this token is not one
    // we should accept: 401 tells the client to sign in again.
    return { ok: false, status: 401, message: "The access token has no user or company. Disconnect and connect again." };
  }
  const userId = parsed.data.sub;
  const orgId = parsed.data[ORG_CLAIM];

  const row = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) {
    // The token is genuine, but the person is no longer in that company.
    return {
      ok: false,
      status: 403,
      message: "You are no longer a member of the company you connected with. Ask an admin to add you back, or connect again and choose another company.",
    };
  }
  return { ok: true, identity: { userId, orgId, role: toRole(row.role) } };
}

/**
 * Packs the identity into the SDK's AuthInfo, which createMcpHandler passes to
 * the server factory for this one request (handler.ts reads it back).
 */
export function toAuthInfo(token: string, claims: Record<string, unknown>, identity: Identity, resource: string): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: scope.split(" ").filter(Boolean),
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    extra: { identity },
  };
}

/** Reads the identity back out of AuthInfo. Throws if it's missing, which would be a wiring bug. */
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("No identity for this request: /mcp must run behind the token check in index.ts.");
  return identity;
}
