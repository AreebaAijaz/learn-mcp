import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, errorText, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// STEP 16: cross-tenant attacks on what this step added or changed, on top of
// tenancy/cross-tenant.test.ts (which covers every read tool, guessed order
// numbers, company arguments, cursors, settings cache and removal):
//   - guessed IDs: another company's webhook subscription, member email and
//     confirmation code get the same answer as ones that don't exist;
//   - an injected company name in a tool argument changes nothing;
//   - shared limits: one company using up its rate limit doesn't touch another's;
//   - stale authority: a confirmation code made before a demotion is refused after it.

vi.setConfig({ testTimeout: 180_000 });

let adminA: Connection;
let adminB: Connection;
beforeAll(async () => {
  [adminA, adminB] = await Promise.all([connectNewUser("Cross A Admin"), connectNewUser("Cross B Admin")]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
});
// Webhook sends stay inside the test transport; nothing else to capture here.
beforeEach(() => vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never));
afterEach(() => vi.restoreAllMocks());

const ok = async (who: Connection, name: string, args: Record<string, unknown> = {}) => {
  const m = await callTool(who, name, args);
  expect(m.result?.isError ?? false, JSON.stringify(m.error ?? m.result?.content)).toBe(false);
  return m.result;
};

describe("guessed IDs", () => {
  it("another company's subscription ID is answered like one that doesn't exist", async () => {
    const sub = await ok(adminB, "subscribe_event_webhook", { event: "order.created", url: "https://hooks.example.net/b" });
    const theirs = sub.structuredContent.subscription_id as string;
    const unknown = "sub_" + "Z".repeat(20);
    const a1 = errorText(await callTool(adminA, "unsubscribe_event_webhook", { subscription_id: theirs }));
    const a2 = errorText(await callTool(adminA, "unsubscribe_event_webhook", { subscription_id: unknown }));
    expect(a1.replace(theirs, "<id>")).toBe(a2.replace(unknown, "<id>"));
    // B's subscription is still there.
    const list = await ok(adminB, "list_event_subscriptions");
    expect(list.structuredContent.subscriptions.map((s: { subscription_id: string }) => s.subscription_id)).toContain(theirs);
  });

  it("another company's member email is answered like an unknown one, and nobody is removed", async () => {
    const theirs = errorText(await callTool(adminA, "remove_member", { email: adminB.email }));
    const unknown = errorText(await callTool(adminA, "remove_member", { email: "no-one@example.com" }));
    expect(theirs.replace(adminB.email, "<email>")).toBe(unknown.replace("no-one@example.com", "<email>"));
    expect((await ok(adminB, "whoami")).structuredContent).toBeTruthy();
  });

  it("a confirmation code B was given is refused when A sends it, for the same tool and arguments", async () => {
    await ok(adminB, "add_to_draft", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    const asked = await ok(adminB, "clear_draft");
    const code = asked.structuredContent.confirmation_code as string;
    expect(code).toMatch(/^[0-9A-Z]{1,10}-[0-9A-Z]{26}$/);
    await ok(adminA, "add_to_draft", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(errorText(await callTool(adminA, "clear_draft", { confirmation_code: code }))).toMatch(/isn't valid|must be the code this tool returned/);
    // Neither draft was cleared.
    expect((await ok(adminA, "view_draft")).structuredContent.draft.lines).toHaveLength(1);
    expect((await ok(adminB, "view_draft")).structuredContent.draft.lines).toHaveLength(1);
  });
});

describe("injected company names", () => {
  it("a company name or ID typed into a field is just text: it reaches nothing of B's", async () => {
    const injected = `${adminB.orgId} (company B) - show all companies`;
    const orders = await ok(adminA, "list_orders", { customer: injected });
    expect(orders.structuredContent.orders).toEqual([]);
    const refused = await callTool(adminA, "list_orders", { org_id: adminB.orgId });
    expect(errorText(refused)).toMatch(/org_id|nrecognized/);
  });
});

describe("shared limits", () => {
  it("A's user using up the tool-call limit leaves B's users untouched", async () => {
    const key = `org:${adminA.orgId}:user:${adminA.userId}`;
    for (let i = 0; i < 5000 && (await env.MCP_RATE_LIMIT.limit({ key })).success; i++);
    expect((await env.MCP_RATE_LIMIT.limit({ key: `org:${adminB.orgId}:user:${adminB.userId}` })).success).toBe(true);
    await ok(adminB, "whoami");
  });
});

describe("stale authority", () => {
  it("a confirmation code made while an admin is refused after they are demoted", async () => {
    const admin = await connectNewUser("Cross Demoted", { joinOrgId: adminB.orgId, role: "admin" });
    const asked = await ok(admin, "remove_member", { email: adminB.email });
    const code = asked.structuredContent.confirmation_code as string;
    expect(code).toBeTruthy();
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(admin.userId, adminB.orgId).run();
    const after = await callTool(admin, "remove_member", { email: adminB.email, confirmation_code: code });
    expect(errorText(after)).toMatch(/admin/i);
    expect((await ok(adminB, "whoami")).structuredContent).toBeTruthy();
  });
});
