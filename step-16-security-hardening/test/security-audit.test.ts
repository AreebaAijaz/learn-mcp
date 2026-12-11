import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditResultOf, auditSink } from "../src/audit";
import { RATE_LIMIT_PERIOD_SECONDS, RATE_LIMITED } from "../src/index";
import { callTool, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwner, asOwnerFor } from "./helpers/owner";

// STEP 16: the audit log (0019) and the per-user tool-call limit.
// test/capture-events.ts captures audit writes for every other file; this one
// lets them reach the database.

vi.setConfig({ testTimeout: 180_000 });

let adminA: Connection;
let adminB: Connection;
beforeAll(async () => {
  vi.mocked(auditSink.write).mockRestore();
  [adminA, adminB] = await Promise.all([connectNewUser("Audit A Admin"), connectNewUser("Audit B Admin")]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
});

// Other files may share this module instance: capture audit writes again
// when this file is done, as test/capture-events.ts does.
afterAll(() => {
  vi.spyOn(auditSink, "write").mockResolvedValue(undefined);
});

type AuditRow = { org_id: string; actor: string; tool: string; result: string; request_id: string; at: string; audit_id: string };

/** The company's audit rows for one tool, read as the owner with the company set (row-level security applies). */
async function auditRows(orgId: string, tool: string, wantAtLeast = 1): Promise<AuditRow[]> {
  // The row is written after the answer (waitUntil), so give it a moment.
  for (let i = 0; i < 20; i++) {
    // The owner role bypasses row-level security, so name the company too.
    const rows = await asOwnerFor(orgId, (q) => q("SELECT * FROM audit_log WHERE org_id = $1 AND tool = $2 ORDER BY at", [orgId, tool]));
    if (rows.length >= wantAtLeast) return rows as AuditRow[];
    await new Promise((r) => setTimeout(r, 500));
  }
  return [];
}

describe("the audit log", () => {
  it("records a tool call: company, user, tool, result, request ID and time", async () => {
    const message = await callTool(adminA, "create_order", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 2 }] });
    expect(message.result.isError ?? false).toBe(false);
    const [row] = await auditRows(adminA.orgId, "create_order");
    expect(row).toMatchObject({ org_id: adminA.orgId, actor: adminA.userId, tool: "create_order", result: "ok" });
    expect(row!.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Object.keys(row!).sort()).toEqual(["actor", "at", "audit_id", "org_id", "request_id", "result", "tool"]);
  });

  it("records refusals and confirmations too, and never the arguments or personal data", async () => {
    await callTool(adminA, "whoami");
    await callTool(adminA, "create_order", { customer: "Nobody Traders", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    await callTool(adminA, "remove_member", { email: adminB.email });
    const rows = [
      ...(await auditRows(adminA.orgId, "create_order", 2)),
      ...(await auditRows(adminA.orgId, "remove_member")),
      ...(await auditRows(adminA.orgId, "whoami")),
    ];
    expect(rows.map((r) => r.result)).toEqual(expect.arrayContaining(["ok", "error"]));
    const all = JSON.stringify(rows);
    for (const personal of [adminA.email, adminB.email, "Audit A Admin", "Nobody Traders", "Rawal Retail", "Sugar 1kg", adminA.token]) {
      expect(all).not.toContain(personal);
    }
  });

  it("another company can't read it or write into it: the Worker's role can't read the log at all, and can't add a row for another company", async () => {
    await callTool(adminB, "whoami");
    expect(await auditRows(adminB.orgId, "whoami")).not.toHaveLength(0);
    // As the Worker's connector role (through Hyperdrive), with company A set.
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    client.on("error", () => {});
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [adminA.orgId]);
      await client.query("SAVEPOINT s");
      await expect(client.query("SELECT count(*) FROM audit_log WHERE org_id = $1", [adminB.orgId])).rejects.toThrow(/permission denied/);
      await client.query("ROLLBACK TO SAVEPOINT s");
      await expect(
        client.query("INSERT INTO audit_log (org_id, actor, tool, result, request_id) VALUES ($1, 'x', 'whoami', 'ok', gen_random_uuid())", [adminB.orgId]),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  });

  it("is insert-only for the connector role, with row-level security forced", async () => {
    const [rights] = await asOwner(
      `SELECT has_table_privilege('stockroom_app', 'public.audit_log', 'INSERT')   AS i,
              has_table_privilege('stockroom_app', 'public.audit_log', 'SELECT')   AS s,
              has_table_privilege('stockroom_app', 'public.audit_log', 'UPDATE')   AS u,
              has_table_privilege('stockroom_app', 'public.audit_log', 'DELETE')   AS d,
              has_table_privilege('stockroom_app', 'public.audit_log', 'TRUNCATE') AS tr,
              (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.audit_log'::regclass) AS forced`,
    );
    expect(rights).toEqual({ i: true, s: false, u: false, d: false, tr: false, forced: true });
  });

  it("classifies results without reading their content", () => {
    expect(auditResultOf({ content: [] })).toBe("ok");
    expect(auditResultOf({ isError: true, content: [] })).toBe("error");
    expect(auditResultOf({ inputRequests: {}, requestState: "x" })).toBe("input_required");
    expect(auditResultOf({ structuredContent: { status: "confirmation_needed" } })).toBe("input_required");
  });
});

describe("the per-user rate limit", () => {
  it("answers 429 with Retry-After once the user's tool calls are used up, and only for that user", async () => {
    const user = await connectNewUser("Rate Limited", { joinOrgId: adminA.orgId, role: "member" });
    const key = `org:${user.orgId}:user:${user.userId}`;
    // Use up the window directly through the same binding the Worker uses.
    for (let i = 0; i < 5000 && (await env.MCP_RATE_LIMIT.limit({ key })).success; i++);

    const response = await exports.default.fetch("http://localhost:8787/mcp", {
      method: "POST",
      headers: {
        host: "localhost:8787",
        authorization: `Bearer ${user.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "whoami",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(String(RATE_LIMIT_PERIOD_SECONDS));
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(RATE_LIMITED);

    // Another user of the same company is not affected.
    const other = await callTool(adminA, "whoami");
    expect(other.result.isError ?? false).toBe(false);
  });
});
