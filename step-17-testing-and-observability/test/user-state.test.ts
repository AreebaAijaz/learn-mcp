import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type UserState } from "../src/user-state";

// The UserState Durable Object on its own (no Neon, no MCP): how it is named,
// what it keeps apart, the exact rate limit and the clean-up alarm. Every test
// uses fresh random IDs, so no two tests share an object (a shared object
// would let one test use up another's writes).

const fresh = (orgId = `org-${crypto.randomUUID()}`, userId = `user-${crypto.randomUUID()}`) => ({ orgId, userId });

describe("naming: one object per user per company", () => {
  it("is named org:<orgId>:user:<userId> by the tenant helper", () => {
    expect(tenantObjectName({ orgId: "acme", userId: "u1" })).toBe("org:acme:user:u1");
  });

  it("refuses name parts that could forge another name", () => {
    expect(() => tenantObjectName({ orgId: "acme:user:u2", userId: "u1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "acme", userId: "" })).toThrow();
  });

  it("gives the same user ID in two companies two different objects that share nothing", async () => {
    const userId = `same-${crypto.randomUUID()}`;
    const inA = fresh(`org-a-${crypto.randomUUID()}`, userId);
    const inB = fresh(`org-b-${crypto.randomUUID()}`, userId);
    const a = userStateFor(inA);
    const b = userStateFor(inB);
    expect(a.id.equals(b.id)).toBe(false);

    // A draft and writes in company A...
    await a.addToDraft(inA, { customer: "Alpha Customer", items: [{ product: "Alpha Tea", quantity: 3 }] });
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await a.takeWrite(inA)).ok).toBe(true);
    expect((await a.takeWrite(inA)).ok).toBe(false);

    // ...are invisible in company B, which has its own empty draft and full allowance.
    expect(await b.getDraft(inB)).toBeNull();
    expect(await b.takeWrite(inB)).toEqual({ ok: true, remaining: WRITE_LIMIT - 1 });
    expect((await a.getDraft(inA))?.customer).toBe("Alpha Customer");
  });

  it("refuses a call for a different user than the object belongs to", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    await stub.addToDraft(owner, { customer: "Mine" });
    const intruder = fresh(owner.orgId);
    // Called on the instance itself: a throw across RPC is also logged by the
    // runtime as an uncaught error, which would muddy the test run.
    await runInDurableObject(stub, (instance: UserState) => {
      expect(() => instance.getDraft(intruder)).toThrow(/different user/);
      expect(() => instance.takeWrite(intruder)).toThrow(/different user/);
      expect(instance.getDraft(owner)?.customer).toBe("Mine");
    });
  });
});

describe("the draft", () => {
  it("sets quantities, removes a product at 0, and bumps the version on every change", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    const first = await stub.addToDraft(owner, { items: [{ product: "Sugar 1kg", quantity: 5 }] });
    expect(first.ok && first.draft.version).toBe(1);
    const second = await stub.addToDraft(owner, { customer: "Rawal Retail", items: [{ product: "SUGAR 1KG", quantity: 2 }, { product: "Tea", quantity: 1 }] });
    expect(second.ok && second.draft.lines).toEqual([{ product: "Sugar 1kg", quantity: 2 }, { product: "Tea", quantity: 1 }]);
    const third = await stub.addToDraft(owner, { items: [{ product: "tea", quantity: 0 }] });
    expect(third.ok && third.draft).toMatchObject({ version: 3, customer: "Rawal Retail", lines: [{ product: "Sugar 1kg", quantity: 2 }] });
  });

  it("clears only the draft and version it was asked to", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    const r = await stub.addToDraft(owner, { items: [{ product: "Tea", quantity: 1 }] });
    if (!r.ok) throw new Error("expected a draft");
    await stub.addToDraft(owner, { items: [{ product: "Tea", quantity: 2 }] });
    expect(await stub.clearDraft(owner, { draftId: r.draft.draftId, version: 1 })).toEqual({ cleared: false });
    expect(await stub.clearDraft(owner, { draftId: r.draft.draftId, version: 2 })).toEqual({ cleared: true });
    expect(await stub.getDraft(owner)).toBeNull();
  });

  it("holds the draft while it is being submitted, and releases it if the save fails", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    const r = await stub.addToDraft(owner, { customer: "C", items: [{ product: "Tea", quantity: 1 }] });
    if (!r.ok) throw new Error("expected a draft");
    expect(await stub.beginSubmit(owner, r.draft.draftId, 0)).toEqual({ ok: false, reason: "changed" });
    expect((await stub.beginSubmit(owner, r.draft.draftId, 1)).ok).toBe(true);
    expect(await stub.addToDraft(owner, { customer: "Other" })).toEqual({ ok: false, reason: "locked" });
    expect(await stub.beginSubmit(owner, r.draft.draftId, 1)).toEqual({ ok: false, reason: "locked" });
    await stub.abortSubmit(owner, r.draft.draftId);
    expect((await stub.addToDraft(owner, { customer: "Other" })).ok).toBe(true);
  });

  it("is cleared by finishSubmit only for the draft that was saved", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    const r = await stub.addToDraft(owner, { customer: "C", items: [{ product: "Tea", quantity: 1 }] });
    if (!r.ok) throw new Error("expected a draft");
    await stub.finishSubmit(owner, crypto.randomUUID());
    expect(await stub.getDraft(owner)).not.toBeNull();
    await stub.finishSubmit(owner, r.draft.draftId);
    expect(await stub.getDraft(owner)).toBeNull();
  });
});

describe("the write rate limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 50 truly simultaneous writes through`, async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    // All 50 calls are in flight at once; the object takes them one at a time.
    const results = await Promise.all(Array.from({ length: 50 }, () => stub.takeWrite(owner)));
    const allowed = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(50 - WRITE_LIMIT);
    for (const r of refused) {
      if (r.ok) continue;
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(WRITE_WINDOW_MS / 1000);
    }
  });

  it("allows writes again once the oldest ones leave the one-minute window", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.takeWrite(owner);
    expect((await stub.takeWrite(owner)).ok).toBe(false);
    // Move the stored write times 61 seconds into the past.
    await runInDurableObject(stub, (_instance: UserState, state) => {
      const writes = state.storage.kv.get<number[]>("writes") ?? [];
      state.storage.kv.put("writes", writes.map((t) => t - WRITE_WINDOW_MS - 1_000));
    });
    expect(await stub.takeWrite(owner)).toEqual({ ok: true, remaining: WRITE_LIMIT - 1 });
  });
});

describe("the clean-up alarm", () => {
  it("is set for 24 hours after the draft was last touched", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    const r = await stub.addToDraft(owner, { items: [{ product: "Tea", quantity: 1 }] });
    if (!r.ok) throw new Error("expected a draft");
    const alarm = await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
    expect(alarm).toBe(r.draft.updatedAt + DRAFT_TTL_MS);
  });

  it("clears a draft untouched for 24 hours", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    await stub.addToDraft(owner, { customer: "Stale", items: [{ product: "Tea", quantity: 1 }] });
    await runInDurableObject(stub, (_i: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 1_000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft(owner)).toBeNull();
  });

  it("keeps a draft touched in the last 24 hours, and sets the alarm again", async () => {
    const owner = fresh();
    const stub = userStateFor(owner);
    await stub.addToDraft(owner, { customer: "Fresh", items: [{ product: "Tea", quantity: 1 }] });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.getDraft(owner))?.customer).toBe("Fresh");
    const alarm = await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });
});
