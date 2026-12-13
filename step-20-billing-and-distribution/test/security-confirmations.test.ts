import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CONFIRMATION_TTL_SECONDS, confirmationMatches, sealConfirmation, type ConfirmationScope } from "../src/confirm";
import { parseTaskId, TASKS_EXTENSION } from "../src/report-tasks";
import { callTool, callToolEliciting, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { putOnPlan } from "./helpers/billing";

// Step 16, SECURITY.md risk 4: every destructive or irreversible tool asks
// first (a form, or the two-call fallback), and a confirmation that was
// changed, expired, given to another user or company, is missing, or was
// already used is refused, with nothing changed.
vi.setConfig({ testTimeout: 240_000 });

// `any` because these read raw JSON-RPC messages.
/* eslint-disable @typescript-eslint/no-explicit-any */
const CODE = /^[0-9A-Z]{1,10}-[0-9A-Z]{26}$/;
const accept = { confirm: { action: "accept", content: { confirm: true } } };

let adminA: Connection; // company A's admin: does every action
let adminA2: Connection; // a second admin of A: "another user, same company"
let adminB: Connection; // company B's admin: "another company, even its admin"
let memberA: Connection;

beforeAll(async () => {
  adminA = await connectNewUser("Confirm Admin A");
  adminB = await connectNewUser("Confirm Admin B");
  [adminA2, memberA] = await Promise.all([
    connectNewUser("Confirm Admin A2", { joinOrgId: adminA.orgId, role: "admin" }),
    connectNewUser("Confirm Member A", { joinOrgId: adminA.orgId, role: "member" }),
  ]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
  // Step 20: a paid plan, so a year-long report is a small share of the month and needs no cost confirmation
  // (test/billing.test.ts covers that confirmation on the free plan).
  await Promise.all([putOnPlan(adminA.orgId, "pro"), putOnPlan(adminB.orgId, "pro")]);
});

/** First call of the fallback: asserts nothing happened yet and returns the code. */
async function askCode(who: Connection, tool: string, args: Record<string, unknown>): Promise<string> {
  const result = (await callTool(who, tool, args)).result;
  expect(result?.isError, `${tool}: ${JSON.stringify(result?.content)}`).toBeFalsy();
  const code = result.structuredContent.confirmation_code;
  expect(code, tool).toMatch(CODE);
  expect(result.structuredContent.status ?? (result.structuredContent.cancelled === false ? "confirmation_needed" : "")).toBe("confirmation_needed");
  return code;
}

/** A call that must be refused: an error result, never a success. */
async function refused(who: Connection, tool: string, args: Record<string, unknown>): Promise<string> {
  const message = await callTool(who, tool, args);
  expect(message.result?.isError || message.error, `${tool} should be refused: ${JSON.stringify(message.result?.structuredContent)}`).toBeTruthy();
  return errorText(message);
}

/** A correctly sealed code for `scope` that expired a minute ago. */
const expiredCode = (scope: ConfirmationScope) => sealConfirmation(scope, Date.now() - (CONFIRMATION_TTL_SECONDS + 60) * 1000);

const draftOf = async (who: Connection) => (await callTool(who, "view_draft", {})).result.structuredContent.draft;

describe("the seal itself", () => {
  it("binds company, user, tool, subject, arguments and expiry, and nothing else matches", async () => {
    const scope: ConfirmationScope = { tool: "remove_member", orgId: "orgA", userId: "u1", subject: "m1", args: { email: "x@example.com" } };
    const code = await sealConfirmation(scope);
    expect(code).toMatch(CODE);
    expect(code).not.toContain(".");
    expect(await confirmationMatches(code, scope)).toBe(true);
    // Argument order doesn't matter; values do.
    expect(await confirmationMatches(code, { ...scope, args: { email: "x@example.com" } })).toBe(true);
    for (const changed of [
      { ...scope, orgId: "orgB" },
      { ...scope, userId: "u2" },
      { ...scope, tool: "clear_draft" },
      { ...scope, subject: "m2" },
      { ...scope, args: { email: "y@example.com" } },
      { ...scope, args: {} },
    ]) {
      expect(await confirmationMatches(code, changed)).toBe(false);
    }
    expect(await confirmationMatches(await expiredCode(scope), scope)).toBe(false);
    // Dated further ahead than the server ever issues: refused too.
    expect(await confirmationMatches(await sealConfirmation(scope, Date.now() + 3_600_000), scope)).toBe(false);
    expect(await confirmationMatches(undefined, scope)).toBe(false);
    expect(await confirmationMatches("eyJhbGciOi.eyJzdWIi.c2ln", scope)).toBe(false);
  });
});

describe("remove_member", () => {
  it("refuses changed arguments, expired, another admin, another company's admin and a replay; works once", async () => {
    const target = await connectNewUser("Confirm Target", { joinOrgId: adminA.orgId, role: "member" });
    const other = await connectNewUser("Confirm Other", { joinOrgId: adminA.orgId, role: "member" });
    const code = await askCode(adminA, "remove_member", { email: target.email });

    expect(await refused(adminA, "remove_member", { email: other.email, confirmation_code: code })).toMatch(/Nothing was changed/);
    expect(await refused(adminA2, "remove_member", { email: target.email, confirmation_code: code })).toMatch(/Nothing was changed/);
    expect(await refused(adminB, "remove_member", { email: target.email, confirmation_code: code })).toMatch(/No member of this company/);
    const membership = await env.AUTH_DB.prepare(`SELECT "id" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(target.userId, adminA.orgId).first<{ id: string }>();
    const stale = await expiredCode({ tool: "remove_member", orgId: adminA.orgId, userId: adminA.userId, subject: membership!.id, args: { email: target.email } });
    expect(await refused(adminA, "remove_member", { email: target.email, confirmation_code: stale })).toMatch(/expired/);
    // Still a member after all of that.
    expect((await callTool(target, "whoami", {})).result.structuredContent.orgId).toBe(adminA.orgId);

    const done = (await callTool(adminA, "remove_member", { email: target.email, confirmation_code: code })).result;
    expect(done.structuredContent).toEqual({ removed: target.email.toLowerCase() });
    // Invited back (a new membership): the old code can't remove them again.
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), adminA.orgId, target.userId, new Date().toISOString())
      .run();
    expect(await refused(adminA, "remove_member", { email: target.email, confirmation_code: code })).toMatch(/already used|expired|another member/);
  });

  it("with forms: missing or tampered requestState asks again or refuses; another user's state is refused", async () => {
    const target = await connectNewUser("Confirm Form Target", { joinOrgId: adminA.orgId, role: "member" });
    const asked = (await callToolEliciting(adminA, "remove_member", { email: target.email })).result;
    expect(asked.resultType).toBe("input_required");
    const form = asked.inputRequests.confirm.params;
    expect(Object.keys(form.requestedSchema.properties)).toEqual(["confirm"]);
    expect(form.requestedSchema.properties.confirm.type).toBe("boolean");
    expect(JSON.stringify(form)).not.toMatch(/password|token|card|secret/i);

    // The answer without the state: asked again, nothing removed.
    const noState = (await callToolEliciting(adminA, "remove_member", { email: target.email }, { inputResponses: accept })).result;
    expect(noState.resultType).toBe("input_required");
    // A tampered state, another admin's replay, another company's admin: refused.
    const tampered = asked.requestState.replace(/.$/, (c: string) => (c === "A" ? "B" : "A"));
    expect(errorText(await callToolEliciting(adminA, "remove_member", { email: target.email }, { requestState: tampered, inputResponses: accept }))).toMatch(/Nothing was changed/);
    expect(errorText(await callToolEliciting(adminA2, "remove_member", { email: target.email }, { requestState: asked.requestState, inputResponses: accept }))).toMatch(/Nothing was changed/);
    expect(errorText(await callToolEliciting(adminB, "remove_member", { email: target.email }, { requestState: asked.requestState, inputResponses: accept }))).toMatch(/No member/);
    // Changed arguments with the right state: refused.
    expect(errorText(await callToolEliciting(adminA, "remove_member", { email: memberA.email }, { requestState: asked.requestState, inputResponses: accept }))).toMatch(/Nothing was changed/);
    expect((await callTool(target, "whoami", {})).result.structuredContent.orgId).toBe(adminA.orgId);

    const done = (await callToolEliciting(adminA, "remove_member", { email: target.email }, { requestState: asked.requestState, inputResponses: accept })).result;
    expect(done.structuredContent.removed).toBe(target.email.toLowerCase());
  });
});

describe("clear_draft and submit_draft", () => {
  it("clear_draft: a changed draft, expired, another user, another company and a replay are refused", async () => {
    await callTool(memberA, "add_to_draft", { customer: "Rawal Retail" });
    const code = await askCode(memberA, "clear_draft", {});
    // The draft changes after the code was given: refused.
    await callTool(memberA, "add_to_draft", { order_date: "2026-01-05" });
    expect(await refused(memberA, "clear_draft", { confirmation_code: code })).toMatch(/Nothing was changed/);
    const fresh = await askCode(memberA, "clear_draft", {});
    // Another user of A and B's admin, each with a draft of their own.
    await callTool(adminA2, "add_to_draft", { customer: "Rawal Retail" });
    await callTool(adminB, "add_to_draft", { customer: "Rawal Retail" });
    expect(await refused(adminA2, "clear_draft", { confirmation_code: fresh })).toMatch(/Nothing was changed/);
    expect(await refused(adminB, "clear_draft", { confirmation_code: fresh })).toMatch(/Nothing was changed/);
    const draft = await draftOf(memberA);
    const stale = await expiredCode({ tool: "clear_draft", orgId: adminA.orgId, userId: memberA.userId, subject: `${draft.draft_id}:${draft.version}` });
    expect(await refused(memberA, "clear_draft", { confirmation_code: stale })).toMatch(/Nothing was changed/);
    expect(await draftOf(memberA)).not.toBeNull();
    expect(await draftOf(adminB)).not.toBeNull();

    expect((await callTool(memberA, "clear_draft", { confirmation_code: fresh })).result.structuredContent.status).toBe("cleared");
    // Replay: refused or nothing to clear; never a second "cleared".
    const replay = (await callTool(memberA, "clear_draft", { confirmation_code: fresh })).result;
    expect(replay.structuredContent?.status).not.toBe("cleared");
    await callTool(adminA2, "clear_draft", {});
    await callTool(adminB, "clear_draft", {});
  });

  it("submit_draft: another company's admin can't submit with A's code, and a replay makes no second order", async () => {
    const rep = await connectNewUser("Confirm Submitter", { joinOrgId: adminA.orgId, role: "member" });
    await callTool(rep, "add_to_draft", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 2 }] });
    const code = await askCode(rep, "submit_draft", {});
    await callTool(adminB, "add_to_draft", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 2 }] });
    expect(await refused(adminB, "submit_draft", { confirmation_code: code })).toMatch(/Nothing was changed|isn't valid/);
    const draft = await draftOf(rep);
    const stale = await expiredCode({ tool: "submit_draft", orgId: adminA.orgId, userId: rep.userId, subject: `${draft.draft_id}:${draft.version}` });
    expect(await refused(rep, "submit_draft", { confirmation_code: stale })).toMatch(/Nothing was changed|isn't valid/);
    const saved = (await callTool(rep, "submit_draft", { confirmation_code: code })).result;
    expect(saved.structuredContent.status, JSON.stringify(saved.content)).toBe("submitted");
    const replay = await callTool(rep, "submit_draft", { confirmation_code: code });
    expect(replay.result?.structuredContent?.status).not.toBe("submitted");
    await callTool(adminB, "clear_draft", {});
  });
});

describe("cancel_report (fallback added in step 16)", () => {
  it("refuses another run, expired, another user, another company's admin and a replay; cancels once", async () => {
    const tasks = { extensions: { [TASKS_EXTENSION]: {} } };
    // An 18-month report as a task waits for its size confirmation: still running, so cancellable.
    const started = await rpc(adminA, "tools/call", { name: "generate_sales_report", arguments: { year: 2026, months: 18 } }, "generate_sales_report", tasks);
    const runId = parseTaskId(started.result.taskId)!.runId;
    const adminCode = await askCode(adminA, "cancel_report", { run_id: runId });
    // The code is for this run only: another run code is refused (here, not found).
    expect(await refused(adminA, "cancel_report", { run_id: "ZZZZZZZZZZ", confirmation_code: adminCode })).not.toMatch(/was cancelled\./);
    expect(await refused(adminA2, "cancel_report", { run_id: runId, confirmation_code: adminCode })).toMatch(/Nothing was cancelled/);
    expect(await refused(adminB, "cancel_report", { run_id: runId, confirmation_code: adminCode })).not.toMatch(/was cancelled\./);
    const stale = await expiredCode({ tool: "cancel_report", orgId: adminA.orgId, userId: adminA.userId, subject: runId, args: { run_id: runId } });
    expect(await refused(adminA, "cancel_report", { run_id: runId, confirmation_code: stale })).toMatch(/Nothing was cancelled/);

    const done = (await callTool(adminA, "cancel_report", { run_id: runId, confirmation_code: adminCode })).result;
    expect(done.structuredContent).toMatchObject({ run_id: runId, cancelled: true });
    const replay = (await callTool(adminA, "cancel_report", { run_id: runId, confirmation_code: adminCode })).result;
    expect(replay.structuredContent?.cancelled ?? false).toBe(false);
  });
});

describe("unsubscribe_event_webhook (fallback added in step 16)", () => {
  it("refuses another subscription, expired, another user, another company's admin and a replay; removes once", async () => {
    const sub = (await callTool(adminA, "subscribe_event_webhook", { event: "order.created", url: "https://confirm.example.net/ok" })).result.structuredContent.subscription_id;
    const sub2 = (await callTool(adminA, "subscribe_event_webhook", { event: "order.created", url: "https://confirm2.example.net/ok" })).result.structuredContent.subscription_id;
    const code = await askCode(adminA, "unsubscribe_event_webhook", { subscription_id: sub });
    expect(await refused(adminA, "unsubscribe_event_webhook", { subscription_id: sub2, confirmation_code: code })).toMatch(/Nothing was removed/);
    expect(await refused(adminA2, "unsubscribe_event_webhook", { subscription_id: sub, confirmation_code: code })).toMatch(/No subscription/);
    expect(await refused(adminB, "unsubscribe_event_webhook", { subscription_id: sub, confirmation_code: code })).toMatch(/No subscription/);
    const stale = await expiredCode({ tool: "unsubscribe_event_webhook", orgId: adminA.orgId, userId: adminA.userId, subject: sub, args: { subscription_id: sub } });
    expect(await refused(adminA, "unsubscribe_event_webhook", { subscription_id: sub, confirmation_code: stale })).toMatch(/Nothing was removed/);
    const done = (await callTool(adminA, "unsubscribe_event_webhook", { subscription_id: sub, confirmation_code: code })).result;
    expect(done.structuredContent).toMatchObject({ subscription_id: sub, removed: true });
    // Subscribed again (a new id): the old code is bound to the old id and already used.
    expect(await refused(adminA, "unsubscribe_event_webhook", { subscription_id: sub, confirmation_code: code })).toMatch(/No subscription|Nothing was removed/);
    await callTool(adminA, "unsubscribe_event_webhook", { subscription_id: sub2 }).then(async (first: any) =>
      callTool(adminA, "unsubscribe_event_webhook", { subscription_id: sub2, confirmation_code: first.result.structuredContent.confirmation_code }),
    );
  });
});

describe("add_policy_document and update_company_playbook (replacing)", () => {
  it("add_policy_document: a new document needs no confirmation; replacing refuses changed text, expired, another admin, B's admin and a replay", async () => {
    const first = (await callTool(adminA, "add_policy_document", { document_id: "confirm.md", text: "1. Version one rule.\n" })).result;
    expect(first.structuredContent).toMatchObject({ document_id: "confirm.md", version: 1, replaced: false });
    const args = { document_id: "confirm.md", text: "1. Version two rule.\n" };
    const code = await askCode(adminA, "add_policy_document", args);
    expect(await refused(adminA, "add_policy_document", { ...args, text: "1. Something else entirely.\n", confirmation_code: code })).toMatch(/Nothing was replaced/);
    expect(await refused(adminA2, "add_policy_document", { ...args, confirmation_code: code })).toMatch(/Nothing was replaced/);
    await callTool(adminB, "add_policy_document", { document_id: "confirm.md", text: "1. B's own rule.\n" });
    expect(await refused(adminB, "add_policy_document", { ...args, confirmation_code: code })).toMatch(/Nothing was replaced/);
    const stale = await expiredCode({ tool: "add_policy_document", orgId: adminA.orgId, userId: adminA.userId, subject: "confirm.md:v1", args });
    expect(await refused(adminA, "add_policy_document", { ...args, confirmation_code: stale })).toMatch(/Nothing was replaced/);
    const done = (await callTool(adminA, "add_policy_document", { ...args, confirmation_code: code })).result;
    expect(done.structuredContent).toMatchObject({ document_id: "confirm.md", version: 2, replaced: true });
    expect(await refused(adminA, "add_policy_document", { ...args, confirmation_code: code })).toMatch(/Nothing was replaced/);
  });

  it("update_company_playbook: a target alone needs no confirmation; replacing a list refuses changed values, expired, B's admin and a replay", async () => {
    const first = (await callTool(adminA, "update_company_playbook", { sign_off_steps: ["Check totals"] })).result;
    expect(first.isError).toBeFalsy();
    expect((await callTool(adminA, "update_company_playbook", { monthly_revenue_target: 5000 })).result.structuredContent.playbook.monthly_revenue_target).toBe("5000.00");
    const args = { sign_off_steps: ["Check totals", "Sign"] };
    const code = await askCode(adminA, "update_company_playbook", args);
    expect(await refused(adminA, "update_company_playbook", { sign_off_steps: ["Delete everything"], confirmation_code: code })).toMatch(/Nothing was changed/);
    expect(await refused(adminA2, "update_company_playbook", { ...args, confirmation_code: code })).toMatch(/Nothing was changed/);
    await callTool(adminB, "update_company_playbook", { sign_off_steps: ["B step"] });
    expect(await refused(adminB, "update_company_playbook", { ...args, confirmation_code: code })).toMatch(/Nothing was changed/);
    const version = first.structuredContent.playbook.version + 1;
    const stale = await expiredCode({ tool: "update_company_playbook", orgId: adminA.orgId, userId: adminA.userId, subject: `playbook:v${version}`, args });
    expect(await refused(adminA, "update_company_playbook", { ...args, confirmation_code: stale })).toMatch(/Nothing was changed/);
    const done = (await callTool(adminA, "update_company_playbook", { ...args, confirmation_code: code })).result;
    expect(done.structuredContent.playbook.sign_off_steps).toEqual(["Check totals", "Sign"]);
    expect(await refused(adminA, "update_company_playbook", { ...args, confirmation_code: code })).toMatch(/Nothing was changed/);
  });
});
