import { describe, expect, it } from "vitest";
import {
  companyObjectName,
  envelopeFrom,
  tenantKey,
  TenantEnvelopeSchema,
  tenantObjectName,
  toRole,
  type TenantContext,
} from "../../src/tenant";

// Unit tests for the tenant-scoped names every later step builds on: KV keys,
// Durable Object names and the envelope that background work carries.

const A: TenantContext = { orgId: "org_A1", userId: "user_1", role: "member", placement: {}, requestId: crypto.randomUUID() };
const B: TenantContext = { ...A, orgId: "org_B2" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(A, "settings")).toBe("org:org_A1:settings");
    expect(tenantKey(A, "cache", "orders", "2026-11")).toBe("org:org_A1:cache:orders:2026-11");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses a part that could reach into another company's keys", () => {
    // "settings:org:org_B2" would otherwise build a key inside B's space.
    expect(() => tenantKey(A, "x:org:org_B2")).toThrow(/no ':'/);
    expect(() => tenantKey(A, "")).toThrow();
    expect(() => tenantKey(A, "a".repeat(129))).toThrow();
    expect(() => tenantKey({ orgId: "org:B" }, "settings")).toThrow();
  });

  it("needs at least one part after the company", () => {
    expect(() => tenantKey(A)).toThrow(/at least one part/);
  });
});

describe("Durable Object names", () => {
  it("names per-user state by company and user", () => {
    expect(tenantObjectName(A)).toBe("org:org_A1:user:user_1");
    expect(tenantObjectName(A)).not.toBe(tenantObjectName(B));
  });

  it("names company-wide state by company", () => {
    expect(companyObjectName(A)).toBe("org:org_A1");
    expect(() => companyObjectName({ orgId: "" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries company, user and request, and nothing else", () => {
    const envelope = envelopeFrom(A);
    expect(envelope).toEqual({ orgId: A.orgId, userId: A.userId, requestId: A.requestId });
    expect(TenantEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it("refuses an envelope read back with extra or missing fields", () => {
    expect(() => TenantEnvelopeSchema.parse({ ...envelopeFrom(A), role: "admin" })).toThrow();
    expect(() => TenantEnvelopeSchema.parse({ orgId: A.orgId, userId: A.userId })).toThrow();
    expect(() => TenantEnvelopeSchema.parse({ ...envelopeFrom(A), requestId: "not-a-uuid" })).toThrow();
  });
});

describe("toRole", () => {
  it("never grants more than the stored role says", () => {
    expect(toRole("admin")).toBe("admin");
    expect(toRole("owner")).toBe("admin");
    expect(toRole("member,admin")).toBe("admin");
    expect(toRole("member")).toBe("member");
    expect(toRole("superuser")).toBe("member");
    expect(toRole("")).toBe("member");
  });
});
