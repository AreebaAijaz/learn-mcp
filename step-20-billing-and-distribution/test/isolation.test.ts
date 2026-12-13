import type { Client } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, errorText, mcpClient, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// Each company sees only its own sales, and only admins list members.
//
// The cast:
//   alice  admin of company A, which has the whole year of sales
//   carol  a MEMBER of company A (same company, different user)
//   bob    admin of company B, which has only January to June
//   dave   admin of company D, which has no sales at all
// Sales belong to the company, so carol sees exactly what alice sees.

let alice: Connection, carol: Connection, bob: Connection, dave: Connection;
let clientA: Client, clientCarol: Client, clientB: Client, clientD: Client;

beforeAll(async () => {
  alice = await connectNewUser("Alice");
  bob = await connectNewUser("Bob");
  dave = await connectNewUser("Dave");
  carol = await connectNewUser("Carol", { joinOrgId: alice.orgId, role: "member" });
  expect(carol.orgId).toBe(alice.orgId);
  expect(new Set([alice.orgId, bob.orgId, dave.orgId]).size).toBe(3);

  // Different data per company, so a leak would show up as wrong numbers.
  await seedCompany(alice.orgId);
  await seedCompany(bob.orgId, "2026-06-30");

  [clientA, clientCarol, clientB, clientD] = await Promise.all([alice, carol, bob, dave].map(mcpClient));
});

afterAll(async () => {
  await Promise.all([clientA, clientCarol, clientB, clientD].map((c) => c?.close()));
});

/** Asks a question through a real MCP client and returns the rows. */
// `any` rows because structuredContent is untyped JSON; the expects check it.
async function ask(client: Client, args: Record<string, unknown>): Promise<any[]> {
  const result = await client.callTool({ name: "answer_business_question", arguments: args });
  expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
  return (result.structuredContent as { rows: any[] }).rows;
}

describe("sales: company A and company B ask the same question, through a real MCP client", () => {
  it("A gets its own twelve months and B its own six", async () => {
    const [a, b] = await Promise.all([ask(clientA, { question: "monthly_revenue" }), ask(clientB, { question: "monthly_revenue" })]);
    expect(a.map((r) => r.month)).toEqual(["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
    expect(b.map((r) => r.month)).toEqual(["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"]);
    // B's months match A's for the same half year: same source, own rows.
    expect(b).toEqual(a.slice(0, 6));
  });

  it("A and B get different totals for the same question", async () => {
    const [[a], [b]] = await Promise.all([ask(clientA, { question: "average_order_value" }), ask(clientB, { question: "average_order_value" })]);
    expect(a.revenue).toBe("4329305.00");
    expect(a.orders).toBe(367);
    expect(b.revenue).toBe("2168715.00"); // January to June only
    expect(b.orders).toBe(183);
  });

  it("a colleague in company A sees company A's numbers, not their own copy", async () => {
    expect(await ask(clientCarol, { question: "top_customers", limit: 3 })).toEqual(await ask(clientA, { question: "top_customers", limit: 3 }));
  });

  it("a company with no data gets nothing, not someone else's rows", async () => {
    expect(await ask(clientD, { question: "monthly_revenue" })).toEqual([]);
    expect(await ask(clientD, { question: "top_products", limit: 50 })).toEqual([]);
  });

  it("keeps 20 interleaved calls from both companies apart", async () => {
    const calls: Array<{ company: "A" | "B"; client: Client }> = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? { company: "A", client: clientA } : { company: "B", client: clientB },
    );
    const answers = await Promise.all(calls.map(({ client }) => ask(client, { question: "average_order_value" })));
    for (const [i, [rows]] of answers.entries()) {
      expect(rows.revenue).toBe(calls[i]!.company === "A" ? "4329305.00" : "2168715.00");
    }
  });

  it("compare_designs reads each company's own spreadsheet rows too", async () => {
    const counts = async (client: Client) =>
      ((await client.callTool({ name: "compare_designs", arguments: { comparison: "counts" } })).structuredContent as { flat: { order_lines: number }[] }).flat[0]!.order_lines;
    expect(await counts(clientA)).toBe(908);
    expect(await counts(clientB)).toBeLessThan(908);
  });

  it("refuses a company ID passed as an argument, so B can't ask for A's data", async () => {
    const result = await clientB.callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue", org_id: alice.orgId } }).catch((e: Error) => ({ isError: true, content: [{ type: "text", text: e.message }] }));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("org_id");
  });
});

describe("list_company_members: admins only, checked inside the handler on every call", () => {
  it("is listed for members too: hiding it would not be a permission check", async () => {
    const names = (await rpc(carol, "tools/list")).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("list_company_members");
  });

  it("refuses a member with a clear 403-style error", async () => {
    const text = errorText(await callTool(carol, "list_company_members"));
    expect(text).toContain("Forbidden (403)");
    expect(text).toContain('your role in this company is "member"');
  });

  it("lists the admin's own company only, with roles", async () => {
    const { result } = await callTool(alice, "list_company_members");
    expect(result.isError).toBeFalsy();
    const members = result.structuredContent.members as { email: string; role: string }[];
    expect(members.map((m) => [m.email, m.role])).toEqual([
      [alice.email, "admin"],
      [carol.email, "member"],
    ]);
    expect(members.map((m) => m.email)).not.toContain(bob.email);
  });

  it("re-checks the role on every call: promote, then demote, with the same token", async () => {
    const setRole = (role: string) =>
      env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?`).bind(role, carol.userId, alice.orgId).run();

    await setRole("admin");
    expect((await callTool(carol, "list_company_members")).result.isError).toBeFalsy();

    await setRole("member");
    expect(errorText(await callTool(carol, "list_company_members"))).toContain("Forbidden (403)");
  });
});
