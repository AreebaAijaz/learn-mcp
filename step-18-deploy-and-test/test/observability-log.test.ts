import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorType, installGuards, toolCallLine, toolLog, type ToolCallLine } from "../src/guard";
import type { TenantContext } from "../src/tenant";
import { callTool, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// STEP 17: the structured tool-call log (src/guard.ts, OBSERVABILITY.md).
//
// One JSON line per tool call with exactly: event, tool, userId, orgId,
// requestId, durationMs, outcome and (on an error) errorType. Never the
// tool's arguments, its result, a name, an email, a secret or a token.

vi.setConfig({ testTimeout: 180_000 });

/** The only keys a line may have. A new key needs a deliberate change here. */
const ALLOWED_KEYS = ["durationMs", "errorType", "event", "orgId", "outcome", "requestId", "tool", "userId"];

const TENANT: TenantContext = {
  orgId: "org_logtest",
  userId: "user_logtest",
  role: "admin",
  placement: {},
  requestId: "6f1c1f9e-1d2b-4c3a-9e8f-0a1b2c3d4e5f",
};

/** Personal data and secrets a caller might send. None may reach the log. */
const PRIVATE = {
  customer: "Ayesha Siddiqui Traders",
  email: "ayesha.private@example.com",
  webhook_secret: "whsec_DO_NOT_LOG_0123456789",
  token: "eyJhbGciOiJFZERTQSJ9.do-not-log.signature",
};

/** A pretend McpServer: installGuards wraps registerTool, we keep the wrapped callback. */
function guardedTool(cb: (...args: unknown[]) => unknown): (...args: unknown[]) => Promise<unknown> {
  let wrapped: ((...args: unknown[]) => Promise<unknown>) | undefined;
  const fake = {
    registerTool: (_name: string, _config: unknown, callback: (...args: unknown[]) => Promise<unknown>) => {
      wrapped = callback;
    },
    registerResource: () => undefined,
    registerPrompt: () => undefined,
  };
  // The fake has only the three methods installGuards replaces.
  installGuards(fake as unknown as Parameters<typeof installGuards>[0], TENANT);
  fake.registerTool("find_products", { annotations: { readOnlyHint: true } }, cb as never);
  return wrapped!;
}

function capture(): ToolCallLine[] {
  const lines: ToolCallLine[] = [];
  vi.spyOn(toolLog, "write").mockImplementation((line) => {
    lines.push(line);
  });
  return lines;
}

describe("tool-call log line (unit)", () => {
  afterAll(() => vi.restoreAllMocks());

  it("has only the allowed fields, from the tenant, never the arguments", () => {
    const line = toolCallLine(TENANT, "create_order", 41.6, { outcome: "ok" });
    expect(line).toEqual({
      event: "tool_call",
      tool: "create_order",
      userId: TENANT.userId,
      orgId: TENANT.orgId,
      requestId: TENANT.requestId,
      durationMs: 42,
      outcome: "ok",
    });
  });

  it("logs one line for a good call, without the call's arguments or result", async () => {
    const lines = capture();
    const tool = guardedTool(async () => ({ content: [{ type: "text", text: `Found for ${PRIVATE.email}` }], structuredContent: PRIVATE }));
    await tool(PRIVATE, { authInfo: { token: PRIVATE.token } });
    expect(lines).toHaveLength(1);
    const text = JSON.stringify(lines[0]);
    for (const value of Object.values(PRIVATE)) expect(text).not.toContain(value);
    expect(Object.keys(lines[0]).sort().every((k) => ALLOWED_KEYS.includes(k))).toBe(true);
    expect(lines[0]).toMatchObject({ tool: "find_products", outcome: "ok", orgId: TENANT.orgId, userId: TENANT.userId });
    expect(lines[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it("logs an isError result as tool_error, and a confirmation as input_required", async () => {
    const lines = capture();
    await guardedTool(async () => ({ isError: true, content: [{ type: "text", text: PRIVATE.email }] }))(PRIVATE);
    await guardedTool(async () => ({ structuredContent: { status: "confirmation_needed" } }))(PRIVATE);
    expect(lines.map((l) => [l.outcome, l.errorType])).toEqual([
      ["error", "tool_error"],
      ["input_required", undefined],
    ]);
  });

  it("logs a thrown error by its type only, never its message, and re-throws it unchanged", async () => {
    const lines = capture();
    class DatabaseUnavailableError extends Error {
      override name = "DatabaseUnavailableError";
    }
    const err = new DatabaseUnavailableError(`connect failed for ${PRIVATE.email} with ${PRIVATE.webhook_secret}`);
    await expect(guardedTool(async () => Promise.reject(err))(PRIVATE)).rejects.toBe(err);
    expect(lines).toEqual([expect.objectContaining({ outcome: "error", errorType: "DatabaseUnavailableError" })]);
    expect(JSON.stringify(lines)).not.toContain(PRIVATE.email);
  });

  it("never turns an odd error name into a log value", () => {
    const odd = new Error("x");
    odd.name = `Bad ${PRIVATE.email}`;
    expect(errorType(odd)).toBe("unknown");
    expect(errorType("a string")).toBe("unknown");
  });

  it("writes the line to console.log as one JSON object", () => {
    vi.restoreAllMocks();
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.join(" "));
    });
    toolLog.write(toolCallLine(TENANT, "whoami", 3, { outcome: "ok" }));
    expect(printed).toHaveLength(1);
    expect(JSON.parse(printed[0])).toMatchObject({ event: "tool_call", tool: "whoami" });
  });
});

describe("tool-call log over MCP (integration)", () => {
  let admin: Connection;
  const lines: ToolCallLine[] = [];

  beforeAll(async () => {
    vi.restoreAllMocks();
    admin = await connectNewUser("Log Tester Private Name");
    await seedCompany(admin.orgId);
    vi.spyOn(toolLog, "write").mockImplementation((line) => {
      lines.push(line);
    });
  });
  afterAll(() => vi.restoreAllMocks());

  it("logs each call with this user, company and request, and none of the private values", async () => {
    await callTool(admin, "whoami", {});
    await callTool(admin, "create_order", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    await callTool(admin, "remove_member", { email: PRIVATE.email });

    expect(lines.map((l) => l.tool)).toEqual(["whoami", "create_order", "remove_member"]);
    for (const line of lines) {
      expect(line).toMatchObject({ event: "tool_call", userId: admin.userId, orgId: admin.orgId });
      expect(line.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(Object.keys(line).every((k) => ALLOWED_KEYS.includes(k))).toBe(true);
    }
    // Each call is its own request.
    expect(new Set(lines.map((l) => l.requestId)).size).toBe(3);
    const text = JSON.stringify(lines);
    for (const value of [PRIVATE.email, admin.email, admin.token, "Rawal Retail", "Sugar 1kg", "Log Tester Private Name"]) {
      expect(text).not.toContain(value);
    }
  });
});
