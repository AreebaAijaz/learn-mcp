import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, errorText, rpc } from "../helpers/mcp";
import { connectNewUser, type Connection } from "../helpers/oauth";

// Prompt 3: one tenant context per request, from the token and the membership
// table, never from tool input. Each test acts as one company and must be
// refused, or see only its own company.

// Names a property might have if a tool took a company or user from its input.
const TENANT_LIKE = /(^|_)(org|orgs|org_id|orgid|organization|organization_id|company|company_id|tenant|tenant_id|user_id|userid)$/i;

let admin: Connection; // admin of company A
let other: Connection; // admin of company B

beforeAll(async () => {
  [admin, other] = await Promise.all([connectNewUser("Tenant Admin A"), connectNewUser("Tenant Admin B")]);
});

describe("the tenant context", () => {
  it("carries the company from the token, the role from D1 and the tier", async () => {
    const result = (await callTool(admin, "whoami")).result;
    expect(result.structuredContent).toEqual({ userId: admin.userId, orgId: admin.orgId, role: "manager", tier: "shared" });
  });

  it("refuses a removed member's token on the next call", async () => {
    const member = await connectNewUser("Soon Removed", { joinOrgId: admin.orgId, role: "member" });
    expect((await callTool(member, "whoami")).result.structuredContent.orgId).toBe(admin.orgId);
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(member.userId, admin.orgId).run();
    const message = await callTool(member, "whoami");
    expect(message.result).toBeUndefined();
    expect(JSON.stringify(message.error)).toContain("no longer a member");
  });

  it("treats a demoted manager as staff on the next call, with the same token", async () => {
    const deputy = await connectNewUser("Soon Demoted", { joinOrgId: admin.orgId, role: "admin" });
    expect((await callTool(deputy, "whoami")).result.structuredContent.role).toBe("manager");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(deputy.userId, admin.orgId).run();
    expect((await callTool(deputy, "whoami")).result.structuredContent.role).toBe("staff");
    expect(errorText(await callTool(deputy, "approve_purchase_order", { po_id: 1 }))).toMatch(/Only a manager/);
  });
});

describe("no tool takes a company or user from its input", () => {
  let tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
  beforeAll(async () => {
    tools = (await rpc(admin, "tools/list")).result.tools;
  });

  it("has no input property named like a company or user", () => {
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(TENANT_LIKE.test(property), `${tool.name}.${property}`).toBe(false);
      }
    }
  });

  it("refuses an extra argument naming another company on every tool", async () => {
    for (const tool of tools) {
      const message = await callTool(admin, tool.name, { org_id: other.orgId, user_id: other.userId });
      // Strict schemas refuse unknown keys before the handler runs, so the
      // other company's ID is never read, let alone used.
      expect(errorText(message), tool.name).toMatch(/org_id|unrecognized/i);
    }
  });
});
