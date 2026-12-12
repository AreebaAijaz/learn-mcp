import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { verifyEmailSql } from "../../scripts/verify-email-core";
import { callConfirmed, callTool, errorText } from "../helpers/mcp";
import { Browser, connectNewUser, type Connection } from "../helpers/oauth";

// Prompt 5: company settings (Neon + KV), the company list, and members
// (invite, accept, remove). Every tool takes the company from the token.

vi.setConfig({ testTimeout: 120_000 });

let admin: Connection; // admin of company A
let member: Connection; // member of company A (and admin of their own personal company)
let otherAdmin: Connection; // admin of company B

beforeAll(async () => {
  [admin, otherAdmin] = await Promise.all([connectNewUser("Company Admin A"), connectNewUser("Company Admin B")]);
  member = await connectNewUser("Company Member A", { joinOrgId: admin.orgId, role: "member" });
});

const settingsOf = async (who: Connection) => (await callTool(who, "get_company_settings")).result.structuredContent;

describe("list_my_companies", () => {
  it("lists the caller's companies, marks the one this connection speaks for, and says to reconnect to switch", async () => {
    const result = (await callTool(member, "list_my_companies")).result;
    const companies = result.structuredContent.companies as { id: string; role: string; current: boolean }[];
    expect(companies.map((c) => c.id).sort()).toEqual([admin.orgId, companies.find((c) => c.id !== admin.orgId)!.id].sort());
    expect(companies).toHaveLength(2);
    expect(companies.find((c) => c.current)).toMatchObject({ id: admin.orgId, role: "member" });
    expect(result.content[0].text).toMatch(/connect again/i);
    // B's admin sees only their own company.
    const theirs = (await callTool(otherAdmin, "list_my_companies")).result.structuredContent.companies;
    expect(theirs.map((c: { id: string }) => c.id)).toEqual([otherAdmin.orgId]);
  });
});

describe("company settings", () => {
  it("starts every company on the defaults", async () => {
    expect((await settingsOf(otherAdmin)).settings).toEqual({ currency: "PKR", fiscal_year_start: 7, sales_threshold: "0.00", updated_at: null });
  });

  it("refuses a member's update with a 403 and changes nothing", async () => {
    const message = await callTool(member, "update_company_settings", { currency: "USD" });
    expect(errorText(message)).toMatch(/Forbidden \(403\).*admin/);
    expect((await settingsOf(admin)).settings.currency).toBe("PKR");
  });

  it("lets an admin update, clears the cache, and leaves other companies alone", async () => {
    await settingsOf(admin); // fills the cache
    expect(await env.SETTINGS.get(`org:${admin.orgId}:settings`)).not.toBeNull();
    const updated = (await callTool(admin, "update_company_settings", { currency: "USD", fiscal_year_start: 1, sales_threshold: 50000 })).result;
    expect(updated.isError).toBeFalsy();
    expect(updated.structuredContent.settings).toMatchObject({ currency: "USD", fiscal_year_start: 1, sales_threshold: "50000.00" });
    expect(await env.SETTINGS.get(`org:${admin.orgId}:settings`)).toBeNull();

    // The next read reloads from Neon, a member sees it too, and it is cached again.
    const read = await settingsOf(member);
    expect(read).toMatchObject({ cached: false, settings: { currency: "USD", fiscal_year_start: 1, sales_threshold: "50000.00" } });
    expect((await settingsOf(member)).cached).toBe(true);

    // Company B is untouched, under its own key.
    expect((await settingsOf(otherAdmin)).settings.currency).toBe("PKR");
    expect(JSON.parse((await env.SETTINGS.get(`org:${otherAdmin.orgId}:settings`))!).currency).toBe("PKR");
  });

  it("keeps a partial update's other fields", async () => {
    await callTool(admin, "update_company_settings", { sales_threshold: 75000.5 });
    expect((await settingsOf(admin)).settings).toMatchObject({ currency: "USD", fiscal_year_start: 1, sales_threshold: "75000.50" });
  });

  it("refuses an empty update and bad values", async () => {
    expect(errorText(await callTool(admin, "update_company_settings", {}))).toMatch(/at least one/);
    expect(errorText(await callTool(admin, "update_company_settings", { currency: "usd" }))).toMatch(/currency/);
    expect(errorText(await callTool(admin, "update_company_settings", { fiscal_year_start: 13 }))).toMatch(/fiscal_year_start/);
    expect(errorText(await callTool(admin, "update_company_settings", { sales_threshold: -1 }))).toMatch(/sales_threshold/);
  });
});

/** A person with no token yet: signs up in a browser (no AI app involved). */
async function signUp(email: string): Promise<Browser> {
  const browser = new Browser();
  await browser.post("/sign-up/email", { name: email.split("@")[0], email, password: crypto.randomUUID() });
  return browser;
}

const markVerified = (email: string) => env.AUTH_DB.prepare(verifyEmailSql(email)).run();

describe("invite_member and accepting an invitation", () => {
  it("is admin only", async () => {
    expect(errorText(await callTool(member, "invite_member", { email: "someone@example.com" }))).toMatch(/Forbidden \(403\)/);
  });

  it("lets only the verified invitee accept, on a signed-in page, and makes them a member", async () => {
    const email = `invitee-${crypto.randomUUID()}@example.com`;
    const invited = (await callTool(admin, "invite_member", { email, role: "member" })).result;
    expect(invited.isError).toBeFalsy();
    const { invitation_id, accept_url } = invited.structuredContent;
    expect(accept_url).toBe(`http://localhost:8787/invitations/${invitation_id}`);

    // The accept page exists for that ID.
    const page = await new Browser().fetch(accept_url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("invitation");

    // Someone else, even verified, can't accept it.
    const strangerEmail = `stranger-${crypto.randomUUID()}@example.com`;
    const stranger = await signUp(strangerEmail);
    await markVerified(strangerEmail);
    await expect(stranger.post("/organization/accept-invitation", { invitationId: invitation_id })).rejects.toThrow(/recipient/i);

    // The invitee, before the operator verifies their email: refused.
    const invitee = await signUp(email);
    await expect(invitee.post("/organization/accept-invitation", { invitationId: invitation_id })).rejects.toThrow(/verif/i);

    // After `npm run admin:verify-email`: accepted, as a member of company A.
    await markVerified(email);
    await invitee.post("/organization/accept-invitation", { invitationId: invitation_id });
    const row = await env.AUTH_DB.prepare(
      `SELECT m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ? AND m."organizationId" = ?`,
    )
      .bind(email, admin.orgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("member");
  });

  it("refuses to invite someone who is already a member", async () => {
    expect(errorText(await callTool(admin, "invite_member", { email: member.email }))).toMatch(/already a member/);
  });

  it("puts the invitation in the caller's company only", async () => {
    const email = `b-invitee-${crypto.randomUUID()}@example.com`;
    const { invitation_id } = (await callTool(otherAdmin, "invite_member", { email })).result.structuredContent;
    const row = await env.AUTH_DB.prepare(`SELECT "organizationId" AS org FROM "invitation" WHERE "id" = ?`).bind(invitation_id).first<{ org: string }>();
    expect(row?.org).toBe(otherAdmin.orgId);
  });
});

describe("remove_member", () => {
  it("is admin only", async () => {
    expect(errorText(await callConfirmed(member, "remove_member", { email: admin.email }))).toMatch(/Forbidden \(403\)/);
  });

  it("removes a member, who loses access on their next call and can't refresh", async () => {
    const leaver = await connectNewUser("Leaver", { joinOrgId: admin.orgId, role: "member" });
    expect((await callTool(leaver, "whoami")).result.structuredContent.orgId).toBe(admin.orgId);
    const grants = (table: string) =>
      env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "${table}" WHERE "userId" = ? AND "referenceId" = ?`)
        .bind(leaver.userId, admin.orgId)
        .first<{ n: number }>()
        .then((r) => r?.n ?? 0);
    // Connecting for company A left a refresh token and a consent to remove.
    expect(await grants("oauthRefreshToken")).toBeGreaterThan(0);
    expect(await grants("oauthConsent")).toBeGreaterThan(0);

    const removed = (await callConfirmed(admin, "remove_member", { email: leaver.email })).result;
    expect(removed.isError).toBeFalsy();
    const message = await callTool(leaver, "whoami");
    expect(JSON.stringify(message.error)).toContain("no longer a member");

    // Their refresh tokens and consent for company A are gone (F9, item 15).
    expect(await grants("oauthRefreshToken")).toBe(0);
    expect(await grants("oauthConsent")).toBe(0);
  });

  it("answers the same for an unknown email and another company's member, and never removes across companies", async () => {
    const unknown = errorText(await callConfirmed(admin, "remove_member", { email: `nobody-${crypto.randomUUID()}@example.com` }));
    const elsewhere = errorText(await callConfirmed(admin, "remove_member", { email: otherAdmin.email }));
    expect(unknown).toBe(elsewhere);
    expect((await callTool(otherAdmin, "whoami")).result.structuredContent.role).toBe("admin");
  });

  it("refuses to remove yourself", async () => {
    expect(errorText(await callConfirmed(admin, "remove_member", { email: admin.email }))).toMatch(/yourself/);
  });
});
