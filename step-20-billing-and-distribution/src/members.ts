// The Worker's bindings (env.AUTH_DB). createMcpHandler doesn't pass env to the
// server factory, and this import reads the same bindings without holding data.
import { env } from "cloudflare:workers";
import { getAuth } from "./auth-instance";
import { toRole, type Role, type TenantContext } from "./tenant";

/**
 * Company membership, read from Better Auth's tables in D1. D1 has no
 * row-level security, so every query here is scoped by hand to the company in
 * the request's tenant context, and this is the only module tools use for it.
 * No function takes a company ID of its own: it always comes from `ctx`.
 */

export interface Member {
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

/** The caller's company's members, earliest to join first, at most `limit`. */
export async function listCompanyMembers(
  ctx: Pick<TenantContext, "orgId">,
  limit: number,
): Promise<{ members: Member[]; truncated: boolean }> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ?
      ORDER BY m."createdAt" ASC
      LIMIT ?`,
  )
    .bind(ctx.orgId, limit + 1)
    .all<{ name: string; email: string; role: string; joinedAt: string }>();
  return {
    members: results.slice(0, limit).map((r) => ({
      name: r.name,
      email: r.email,
      role: toRole(r.role),
      joinedAt: new Date(r.joinedAt).toISOString(),
    })),
    truncated: results.length > limit,
  };
}

/** A membership change the caller asked for that can't be done; the message says why. */
export class MemberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemberError";
  }
}

export interface MyCompany {
  id: string;
  name: string;
  role: Role;
  current: boolean;
}

/**
 * Every company the CALLER belongs to (never anyone else's list), marking the
 * one this connection speaks for. Scoped by the user ID from the token.
 */
export async function listMyCompanies(ctx: Pick<TenantContext, "orgId" | "userId">): Promise<MyCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
      WHERE m."userId" = ?
      ORDER BY m."createdAt" ASC
      LIMIT 100`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((r) => ({ id: r.id, name: r.name, role: toRole(r.role), current: r.id === ctx.orgId }));
}

// --- Invitations and removal ---------------------------------------------------------
// The organization plugin's own endpoints (invite-member, remove-member) expect a
// signed-in BROWSER session, not the connector's OAuth token. So the tools write
// through Better Auth's database adapter, inside this module, with the company
// from the tenant context; the tool has already checked the caller is an admin.

/** How long an invitation stays open: the plugin's own default, 48 hours. */
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

type UserRow = { id: string; email: string };
type MemberRow = { id: string; userId: string; organizationId: string; role: string };
type InvitationRow = { id: string; email: string; role: string; expiresAt: Date | string };

async function adapter() {
  return (await getAuth().$context).adapter;
}

async function memberByEmail(orgId: string, email: string): Promise<{ user: UserRow; member: MemberRow } | null> {
  const db = await adapter();
  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  if (!user) return null;
  const member = await db.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: user.id },
    ],
  });
  return member ? { user, member } : null;
}

/**
 * Step 16: the membership remove_member would remove, so its confirmation can
 * be bound to that exact membership (its row id changes if the person is
 * removed and invited again). The same null for "no such person" and "not in
 * this company".
 */
export async function findMembership(ctx: Pick<TenantContext, "orgId">, email: string): Promise<{ membershipId: string; userId: string; email: string } | null> {
  const address = email.trim().toLowerCase();
  const found = await memberByEmail(ctx.orgId, address);
  return found ? { membershipId: found.member.id, userId: found.user.id, email: address } : null;
}

export interface Invitation {
  invitationId: string;
  email: string;
  role: Role;
  expiresAt: string;
}

/**
 * Invites `email` into the caller's company with `role`. Inviting the same
 * address again renews the open invitation instead of making a second one.
 * The server sends no email: the admin shares the accept link themselves.
 */
export async function inviteMember(ctx: Pick<TenantContext, "orgId" | "userId">, email: string, role: Role): Promise<Invitation> {
  const address = email.trim().toLowerCase();
  if (await memberByEmail(ctx.orgId, address)) throw new MemberError(`${address} is already a member of this company.`);

  const db = await adapter();
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const open = await db.findOne<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });
  const row = open
    ? await db.update<InvitationRow>({ model: "invitation", where: [{ field: "id", value: open.id }], update: { role, expiresAt, inviterId: ctx.userId } })
    : await db.create<Record<string, unknown>, InvitationRow>({
        model: "invitation",
        data: { organizationId: ctx.orgId, email: address, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: ctx.userId },
      });
  if (!row) throw new MemberError("The invitation could not be saved. Try again.");
  return { invitationId: row.id, email: address, role, expiresAt: expiresAt.toISOString() };
}

/**
 * Removes `email` from the caller's company, and with it every grant that
 * person's apps hold for this company: their refresh tokens and consents
 * (F9, item 15), so no app can get a new token for it. Their current access
 * token stops working on its next call, because resolveTenant() re-checks
 * membership on every request.
 *
 * The same answer for "no such person" and "not in this company", so the tool
 * never reveals whether an address has an account elsewhere.
 */
export async function removeMember(ctx: Pick<TenantContext, "orgId" | "userId">, email: string): Promise<{ email: string; userId: string }> {
  const address = email.trim().toLowerCase();
  const found = await memberByEmail(ctx.orgId, address);
  if (!found) throw new MemberError("No member of this company has that email address. Check it with list_company_members.");
  if (found.user.id === ctx.userId) {
    throw new MemberError("You can't remove yourself. Ask another admin of this company to do it.");
  }
  const db = await adapter();
  if (toRole(found.member.role) === "admin") {
    const admins = (await listCompanyMembers(ctx, 1000)).members.filter((m) => m.role === "admin").length;
    if (admins <= 1) throw new MemberError("That person is the company's last admin. Make someone else an admin first.");
  }

  await db.delete({ model: "member", where: [{ field: "id", value: found.member.id }] });
  const grants = [
    { field: "userId", value: found.user.id },
    { field: "referenceId", value: ctx.orgId },
  ];
  await db.deleteMany({ model: "oauthRefreshToken", where: grants });
  await db.deleteMany({ model: "oauthConsent", where: grants });
  // Their browser sessions stop pointing at this company.
  await db.updateMany({
    model: "session",
    where: [
      { field: "userId", value: found.user.id },
      { field: "activeOrganizationId", value: ctx.orgId },
    ],
    update: { activeOrganizationId: null },
  });
  // Step 14: the removed user's id, so the caller can cancel tasks waiting on them.
  return { email: address, userId: found.user.id };
}
