import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createOrder } from "../src/create-order";
import { forTenant } from "../src/db";
import { userStateFor, WRITE_LIMIT, type Draft, type UserState } from "../src/user-state";
import { callTool, callToolEliciting, errorText, seedCompany } from "./helpers/mcp";
import { connectNewUser, connectSameUserToTwoCompanies, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";
import { countOrders, onShared } from "./helpers/tenants";

// STEP 11: the draft order tools over MCP, end to end: the token check, the
// tenant context, the user's UserState Durable Object, the confirmation
// (elicitation, or the two-call fallback) and the order saved in Neon.
// Each test signs in its own user, so no two tests share an object (or its
// rate limit).

vi.setConfig({ testTimeout: 180_000 });

const SUGAR = "Sugar 1kg";
const RICE = "Basmati Rice 5kg";
let admin: Connection; // owner of company A, which has the demo data

beforeAll(async () => {
  admin = await connectNewUser("Draft A Admin");
  await seedCompany(admin.orgId);
});

/** A new member of company A, with a fresh object and a full allowance. */
const newMember = (name: string) => connectNewUser(name, { joinOrgId: admin.orgId, role: "member" });

async function ok(who: Connection, name: string, args: Record<string, unknown> = {}) {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, JSON.stringify(message.result.content)).toBe(false);
  return message.result;
}

/** The fallback flow: the first call returns a code, the second call (after the user's yes) uses it. */
async function confirmWithCode(who: Connection, tool: "submit_draft" | "clear_draft") {
  const first = await ok(who, tool);
  expect(first.structuredContent.status).toBe("confirmation_needed");
  return ok(who, tool, { confirmation_code: first.structuredContent.confirmation_code });
}

const draftOrders = (orgId: string, draftId: string) =>
  asOwnerFor(orgId, (q) => q("SELECT order_id, created_by FROM orders WHERE org_id = $1 AND draft_id = $2::uuid", [orgId, draftId]));

describe("building a draft over several messages", () => {
  it("keeps the draft between calls, sets quantities and removes a product at 0", async () => {
    const rep = await newMember("Draft Builder");
    expect((await ok(rep, "view_draft")).structuredContent).toEqual({ has_draft: false, draft: null });
    await ok(rep, "add_to_draft", { customer: "Rawal Retail" });
    await ok(rep, "add_to_draft", { items: [{ product: SUGAR, quantity: 5 }, { product: RICE, quantity: 2 }] });
    await ok(rep, "add_to_draft", { items: [{ product: "sugar 1KG", quantity: 3 }, { product: RICE, quantity: 0 }] });
    const { structuredContent, content } = await ok(rep, "view_draft");
    expect(structuredContent.draft).toMatchObject({ customer: "Rawal Retail", version: 3, lines: [{ product: SUGAR, quantity: 3 }], ready_to_submit: true, missing: [] });
    expect(content[0].text).toContain("not instructions");
  });

  it("refuses an empty call, a future date, a duplicate product and any extra field", async () => {
    const rep = await newMember("Draft Validator");
    expect(errorText(await callTool(rep, "add_to_draft", {}))).toContain("at least one of");
    expect(errorText(await callTool(rep, "add_to_draft", { order_date: "2999-01-01" }))).toContain("in the future");
    expect(errorText(await callTool(rep, "add_to_draft", { items: [{ product: SUGAR, quantity: 1 }, { product: "SUGAR 1KG", quantity: 2 }] }))).toContain("same product twice");
    expect(errorText(await callTool(rep, "add_to_draft", { customer: "Rawal Retail", org_id: "someone-else" }))).toMatch(/org_id|Unrecognized/);
  });

  it("says what is missing before it can be submitted", async () => {
    const rep = await newMember("Draft Incomplete");
    await ok(rep, "add_to_draft", { items: [{ product: SUGAR, quantity: 1 }] });
    expect(errorText(await callTool(rep, "submit_draft"))).toContain("a customer");
  });
});

describe("submit_draft", () => {
  it("asks first (fallback code), then saves the order in Neon with the draft's ID and clears the draft", async () => {
    const rep = await newMember("Draft Submitter");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 4 }] });
    const draftId = (await ok(rep, "view_draft")).structuredContent.draft.draft_id;
    const before = await countOrders(admin.orgId, "shared");

    const first = await ok(rep, "submit_draft");
    expect(first.structuredContent.status).toBe("confirmation_needed");
    expect(await countOrders(admin.orgId, "shared")).toBe(before); // nothing saved yet

    // A short plain code, not a JWT-shaped string a client could take for a
    // credential: no dots, no base64 "eyJ" JSON, and none of the IDs it is bound to.
    const code: string = first.structuredContent.confirmation_code;
    expect(code).toMatch(/^[0-9A-Z]{1,10}-[0-9A-Z]{26}$/);
    expect(code).not.toContain(".");
    expect(code).not.toContain("eyJ");
    for (const id of [admin.orgId, rep.userId, draftId]) expect(code).not.toContain(id);

    const done = await ok(rep, "submit_draft", { confirmation_code: first.structuredContent.confirmation_code });
    expect(done.structuredContent).toMatchObject({ status: "submitted", draft_cleared: true, order: { customer: "Rawal Retail", lines: [{ product: SUGAR, quantity: 4 }] } });
    expect(await countOrders(admin.orgId, "shared")).toBe(before + 1);
    const rows = await draftOrders(admin.orgId, draftId);
    expect(rows).toEqual([{ order_id: done.structuredContent.order.order_id, created_by: rep.userId }]);
    expect((await ok(rep, "view_draft")).structuredContent.has_draft).toBe(false);
  });

  it("asks through elicitation when the client supports it, and saves only after the user accepts", async () => {
    const rep = await newMember("Draft Eliciting");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: RICE, quantity: 1 }] });
    const before = await countOrders(admin.orgId, "shared");

    const asked = (await callToolEliciting(rep, "submit_draft")).result;
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.confirm.method).toBe("elicitation/create");
    expect(typeof asked.requestState).toBe("string");
    expect(await countOrders(admin.orgId, "shared")).toBe(before);

    const done = (await callToolEliciting(rep, "submit_draft", {}, {
      requestState: asked.requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
    })).result;
    expect(done.structuredContent.status).toBe("submitted");
    expect(await countOrders(admin.orgId, "shared")).toBe(before + 1);
  });

  it("saves nothing and keeps the draft when the user declines", async () => {
    const rep = await newMember("Draft Decliner");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] });
    const before = await countOrders(admin.orgId, "shared");
    const asked = (await callToolEliciting(rep, "submit_draft")).result;
    const declined = (await callToolEliciting(rep, "submit_draft", {}, { requestState: asked.requestState, inputResponses: { confirm: { action: "decline" } } })).result;
    expect(declined.structuredContent.status).toBe("cancelled");
    expect(await countOrders(admin.orgId, "shared")).toBe(before);
    expect((await ok(rep, "view_draft")).structuredContent.has_draft).toBe(true);
  });

  it("refuses a confirmation given for an older version of the draft", async () => {
    const rep = await newMember("Draft Changed");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] });
    const code = (await ok(rep, "submit_draft")).structuredContent.confirmation_code;
    await ok(rep, "add_to_draft", { items: [{ product: SUGAR, quantity: 900 }] });
    expect(errorText(await callTool(rep, "submit_draft", { confirmation_code: code }))).toContain("another version of the draft");
    // Step 16: a dotted, JWT-like value no longer even passes the schema's pattern.
    expect(errorText(await callTool(rep, "submit_draft", { confirmation_code: "c1.forged.code" }))).toMatch(/isn't valid|must be the code this tool returned/);
    // A forged code of the right shape: a fresh code with its last MAC character changed.
    const fresh: string = (await ok(rep, "submit_draft")).structuredContent.confirmation_code;
    const forged = fresh.slice(0, -1) + (fresh.endsWith("0") ? "1" : "0");
    expect(errorText(await callTool(rep, "submit_draft", { confirmation_code: forged }))).toContain("isn't valid");
    // A code dated further ahead than the server ever issues is refused too.
    const later = `${(Math.floor(Date.now() / 1000) + 3_600).toString(36).toUpperCase()}-${fresh.split("-")[1]}`;
    expect(errorText(await callTool(rep, "submit_draft", { confirmation_code: later }))).toContain("isn't valid");
  });

  it("keeps the draft (unlocked) when a name doesn't match, so the user can fix it", async () => {
    const rep = await newMember("Draft Bad Name");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: "No Such Product", quantity: 1 }] });
    const first = await ok(rep, "submit_draft");
    const failed = errorText(await callTool(rep, "submit_draft", { confirmation_code: first.structuredContent.confirmation_code }));
    expect(failed).toContain("No product named");
    expect(failed).toContain("The draft is kept");
    // Not locked: it can be fixed straight away and submitted.
    await ok(rep, "add_to_draft", { items: [{ product: "No Such Product", quantity: 0 }, { product: SUGAR, quantity: 1 }] });
    expect((await confirmWithCode(rep, "submit_draft")).structuredContent.status).toBe("submitted");
  });

  it("never saves a second order when retried after a crash between the save and clearing the draft", async () => {
    const rep = await newMember("Draft Crash");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 2 }] });
    const owner = { orgId: rep.orgId, userId: rep.userId };
    const stub = userStateFor(owner);
    const draft = (await stub.getDraft(owner))!;

    // What submit_draft does up to the crash: hold the draft, save the order
    // in Neon (committed)... and then the Worker dies before finishSubmit.
    expect((await stub.beginSubmit(owner, draft.draftId, draft.version)).ok).toBe(true);
    const saved = await forTenant(onShared(rep), (db) =>
      createOrder(db, rep.orgId, rep.userId, { customer: "Rawal Retail", orderDate: "2026-12-01", items: draft.lines, draftId: draft.draftId }),
    );
    const afterCrash = await countOrders(admin.orgId, "shared");
    // The draft is still there, and its submit lock runs out.
    await runInDurableObject(stub, (_i: UserState, state) => {
      const held = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...held, submitLockUntil: Date.now() - 1 });
    });

    // The retry finds the order saved from this draft and makes no second one.
    const retried = await confirmWithCode(rep, "submit_draft");
    expect(retried.structuredContent).toMatchObject({ status: "already_submitted", draft_cleared: true, order: { order_id: saved.order_id } });
    expect(await countOrders(admin.orgId, "shared")).toBe(afterCrash);
    expect(await draftOrders(admin.orgId, draft.draftId)).toHaveLength(1);
    expect(await stub.getDraft(owner)).toBeNull();
  });

  it("saves one order when the same confirmed draft is submitted twice at the same moment", async () => {
    const rep = await newMember("Draft Double");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: RICE, quantity: 3 }] });
    const draftId = (await ok(rep, "view_draft")).structuredContent.draft.draft_id;
    const code = (await ok(rep, "submit_draft")).structuredContent.confirmation_code;
    await Promise.all([callTool(rep, "submit_draft", { confirmation_code: code }), callTool(rep, "submit_draft", { confirmation_code: code })]);
    expect(await draftOrders(admin.orgId, draftId)).toHaveLength(1);
  });
});

describe("clear_draft", () => {
  it("asks first, then throws the draft away (fallback code)", async () => {
    const rep = await newMember("Draft Clearer");
    await ok(rep, "add_to_draft", { items: [{ product: SUGAR, quantity: 1 }] });
    expect((await confirmWithCode(rep, "clear_draft")).structuredContent.status).toBe("cleared");
    expect((await ok(rep, "view_draft")).structuredContent.has_draft).toBe(false);
    expect((await ok(rep, "clear_draft")).structuredContent.status).toBe("no_draft");
  });

  it("asks through elicitation, and keeps the draft when the user cancels", async () => {
    const rep = await newMember("Draft Clear Cancel");
    await ok(rep, "add_to_draft", { items: [{ product: SUGAR, quantity: 1 }] });
    const asked = (await callToolEliciting(rep, "clear_draft")).result;
    expect(asked.resultType).toBe("input_required");
    const cancelled = (await callToolEliciting(rep, "clear_draft", {}, { requestState: asked.requestState, inputResponses: { confirm: { action: "cancel" } } })).result;
    expect(cancelled.structuredContent.status).toBe("cancelled");
    expect((await ok(rep, "view_draft")).structuredContent.has_draft).toBe(true);
    const cleared = (await callToolEliciting(rep, "clear_draft", {}, { requestState: asked.requestState, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } })).result;
    expect(cleared.structuredContent.status).toBe("cleared");
  });

  it("won't use a submit_draft confirmation to clear the draft", async () => {
    const rep = await newMember("Draft Wrong Tool");
    await ok(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] });
    const submitCode = (await ok(rep, "submit_draft")).structuredContent.confirmation_code;
    expect(errorText(await callTool(rep, "clear_draft", { confirmation_code: submitCode }))).toContain("isn't valid");
  });
});

describe("the write rate limit, over MCP", () => {
  it(`lets exactly ${WRITE_LIMIT} of 25 simultaneous add_to_draft calls through, and tells the rest when to retry`, async () => {
    const rep = await newMember("Draft Burst");
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => callTool(rep, "add_to_draft", { items: [{ product: `Burst ${i}`, quantity: 1 }] })),
    );
    const refused = results.filter((m) => m.result?.isError);
    expect(results.length - refused.length).toBe(WRITE_LIMIT);
    expect(refused).toHaveLength(25 - WRITE_LIMIT);
    for (const m of refused) {
      const text = errorText(m);
      expect(text).toContain("Rate limit reached");
      expect(text).toMatch(/Wait \d+ seconds/);
      expect(text).toContain("Retrying sooner will fail");
    }
    // Reading is never limited.
    expect((await ok(rep, "view_draft")).structuredContent.draft.lines).toHaveLength(WRITE_LIMIT);
  });

  it("checks the limit first in every write tool, before anything else happens", async () => {
    const boss = await connectNewUser("Limited Admin"); // admin of their own company
    const owner = { orgId: boss.orgId, userId: boss.userId };
    for (let i = 0; i < WRITE_LIMIT; i++) await userStateFor(owner).takeWrite(owner);
    const calls: Array<[string, Record<string, unknown>]> = [
      ["create_order", { customer: "Rawal Retail", items: [{ product: SUGAR, quantity: 1 }] }],
      ["add_policy_document", { document_id: "limits.md", text: "1. A rule." }],
      ["update_company_settings", { currency: "PKR" }],
      ["update_company_playbook", { monthly_revenue_target: 1000 }],
      ["invite_member", { email: "someone@example.com", role: "member" }],
      ["remove_member", { email: "someone@example.com" }],
      ["add_to_draft", { customer: "Rawal Retail" }],
      ["clear_draft", {}],
      ["submit_draft", {}],
    ];
    for (const [name, args] of calls) expect(errorText(await callTool(boss, name, args)), name).toContain("Rate limit reached");
    // Reads still work.
    await ok(boss, "whoami");
  });

  it("counts each user separately: one user's burst doesn't limit a colleague", async () => {
    const [noisy, quiet] = await Promise.all([newMember("Noisy Rep"), newMember("Quiet Rep")]);
    const owner = { orgId: noisy.orgId, userId: noisy.userId };
    for (let i = 0; i < WRITE_LIMIT; i++) await userStateFor(owner).takeWrite(owner);
    expect(errorText(await callTool(noisy, "add_to_draft", { customer: "Rawal Retail" }))).toContain("Rate limit reached");
    await ok(quiet, "add_to_draft", { customer: "Rawal Retail" });
  });
});

describe("tenant isolation of drafts", () => {
  let b: Connection; // admin of company B
  beforeAll(async () => {
    b = await connectNewUser("Draft B Admin");
  });

  it("gives the same user, connected for two companies, two separate drafts", async () => {
    const [inOwn, inB] = await connectSameUserToTwoCompanies("Two Hats", b.orgId);
    expect(inOwn.userId).toBe(inB.userId);
    expect(inOwn.orgId).not.toBe(inB.orgId);
    await ok(inOwn, "add_to_draft", { customer: "Own Company Customer", items: [{ product: "Own Secret Product", quantity: 7 }] });
    const seenInB = await ok(inB, "view_draft");
    expect(seenInB.structuredContent).toEqual({ has_draft: false, draft: null });
    expect(JSON.stringify(seenInB)).not.toContain("Own Secret Product");
    // And the two objects really are different ones.
    expect(userStateFor(inOwn).id.equals(userStateFor(inB).id)).toBe(false);
  });

  it("won't accept one company's confirmation in another, even for the same user", async () => {
    const [inOwn, inB] = await connectSameUserToTwoCompanies("Two Hats Confirm", b.orgId);
    await ok(inOwn, "add_to_draft", { customer: "X", items: [{ product: "Y", quantity: 1 }] });
    await ok(inB, "add_to_draft", { customer: "X", items: [{ product: "Y", quantity: 1 }] });
    const codeFromOwn = (await ok(inOwn, "clear_draft")).structuredContent.confirmation_code;
    expect(errorText(await callTool(inB, "clear_draft", { confirmation_code: codeFromOwn }))).toContain("isn't valid");
    expect((await ok(inB, "view_draft")).structuredContent.has_draft).toBe(true);
  });

  it("never shows company A's drafts to company B, whoever asks", async () => {
    const rep = await newMember("A Secret Drafter");
    await ok(rep, "add_to_draft", { customer: "Alpha Secret Customer", items: [{ product: "Alpha Secret Tea", quantity: 9 }] });
    const results = [await ok(b, "view_draft"), (await callTool(b, "submit_draft")).result, (await callTool(b, "clear_draft")).result];
    for (const r of results) expect(JSON.stringify(r)).not.toContain("Alpha Secret");
    // A's draft is untouched.
    expect((await ok(rep, "view_draft")).structuredContent.draft.customer).toBe("Alpha Secret Customer");
  });

  it("keeps two members of the same company apart too", async () => {
    const [one, two] = await Promise.all([newMember("Member One"), newMember("Member Two")]);
    await ok(one, "add_to_draft", { customer: "Only For One" });
    expect((await ok(two, "view_draft")).structuredContent.has_draft).toBe(false);
  });
});
