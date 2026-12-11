import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// STEP 16, risk: a secret or token leaking into a tool result, an error or a log.
//
// The test Worker's BETTER_AUTH_SECRET (vitest.config.ts) is a SENTINEL: a
// value that exists only in the tests. We make good calls, bad calls, a
// confirmation and a refusal, capture everything the Worker logs, and check
// that neither the sentinel nor the caller's own access token appears
// anywhere. No real secret file is read.

vi.setConfig({ testTimeout: 180_000 });

const SENTINEL = env.BETTER_AUTH_SECRET;
let admin: Connection;
const logged: string[] = [];

beforeAll(async () => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      original(...args);
    });
  }
  admin = await connectNewUser("Secrets Admin");
  await seedCompany(admin.orgId);
});
afterAll(() => vi.restoreAllMocks());

describe("no secret leaves the server", () => {
  it("the sentinel is long enough to search for", () => {
    expect(SENTINEL.length).toBeGreaterThanOrEqual(32);
  });

  it("appears in no tool result, error or log, and neither does the user's token", async () => {
    const answers = [];
    for (const [name, args] of [
      ["whoami", {}],
      ["get_company_settings", {}],
      ["create_order", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 1 }] }],
      ["create_order", { customer: "Nobody", items: [{ product: "Nothing", quantity: 1 }] }],
      ["remove_member", { email: "nobody@example.com" }],
      ["add_to_draft", { customer: "Rawal Retail", items: [{ product: "Sugar 1kg", quantity: 1 }] }],
      ["clear_draft", {}],
      ["cancel_report", { run_id: "AAAAAAAAAA", confirmation_code: "1-ABCDEFGHIJKLMNOPQRSTUVWXYZ" }],
      ["subscribe_event_webhook", { url: "http://127.0.0.1/hook", event: "order.created" }],
      ["no_such_tool", {}],
    ] as const) {
      answers.push(await callTool(admin, name, args as Record<string, unknown>));
    }
    const everything = JSON.stringify(answers) + "\n" + logged.join("\n");
    expect(everything).not.toContain(SENTINEL);
    expect(everything).not.toContain(admin.token);
    // clear_draft's fallback code is sealed WITH the secret, never made of it.
    const code = answers[6].result?.structuredContent?.confirmation_code;
    expect(typeof code).toBe("string");
    expect(SENTINEL).not.toContain(code.split("-")[1]);
  });

  it("no source file holds a secret-shaped literal or logs a secret or token", () => {
    const sources = env.TEST_SOURCES as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    const SECRET_SHAPES = [
      /sk_(live|test)_[0-9A-Za-z]{10,}/, // Stripe keys
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // private keys
      /postgres(ql)?:\/\/[^\s"'`$]+:[^\s"'`$@]+@/, // a connection string with a password
      /(secret|password|api_?key)\s*[:=]\s*["'`][^"'`\s]{16,}["'`]/i, // an assigned literal
    ];
    const LOGS_A_SECRET = /console\.\w+\([^)]*(BETTER_AUTH_SECRET|\.token\b|authorization|whsec|password)/i;
    for (const [file, text] of Object.entries(sources)) {
      for (const shape of SECRET_SHAPES) expect(text, `${file} matches ${shape}`).not.toMatch(shape);
      expect(text, `${file} logs a secret`).not.toMatch(LOGS_A_SECRET);
    }
  });
});
