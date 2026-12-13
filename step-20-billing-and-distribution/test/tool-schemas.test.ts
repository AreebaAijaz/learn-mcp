import { beforeAll, describe, expect, it, vi } from "vitest";
import { rpc } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// Every client compiles each JSON Schema "pattern" in the tool list with its
// own regex engine. \p{...} / \P{...} (Unicode property escapes) work in
// JavaScript with the u flag, but many other engines can't compile them
// (Python's re rejects them). One such pattern (^[^\p{Cc}]*$ in
// update_company_playbook) made ChatGPT drop this server's whole tool list,
// so every published pattern must avoid them and compile as a plain regex.

vi.setConfig({ testTimeout: 120_000 });

let who: Connection;
beforeAll(async () => {
  who = await connectNewUser("Tool Schemas User");
});

/** Every "pattern" string anywhere inside a JSON Schema. */
function patternsIn(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((child) => patternsIn(child, found));
  else if (node && typeof node === "object")
    for (const [key, value] of Object.entries(node)) {
      if (key === "pattern" && typeof value === "string") found.push(value);
      else patternsIn(value, found);
    }
  return found;
}

describe("tool schemas any client can compile", () => {
  it("publish no Unicode property escapes in any input or output pattern", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { inputSchema: unknown; outputSchema?: unknown }[];
    const patterns = tools.flatMap((tool) => [...patternsIn(tool.inputSchema), ...patternsIn(tool.outputSchema)]);
    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) {
      expect(pattern).not.toMatch(/\[pP]\{/);
      expect(() => new RegExp(pattern)).not.toThrow();
    }
  });

  // Step 11 lesson: ChatGPT's safety checks blocked a call whose parameter
  // looked like a credential (a JWT-shaped value it labelled "access token").
  // No parameter name, anywhere in any schema, may look like a secret.
  it("names no parameter like a secret or a credential", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; inputSchema: unknown; outputSchema?: unknown }[];
    const names: string[] = [];
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === "object")
        for (const [key, value] of Object.entries(node)) {
          if (key === "properties" && value && typeof value === "object") names.push(...Object.keys(value));
          collect(value);
        }
    };
    for (const tool of tools) collect([tool.inputSchema, tool.outputSchema]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).not.toMatch(/token|secret|password|passwd|jwt|credential|api_?key|bearer|session/i);
  });

  it("publishes the step 12 import tools with the right annotations", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; annotations: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    // Adds orders (not read-only, not destructive); every call starts a new import (not idempotent).
    expect(byName.get("bulk_import_orders")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("get_import_status")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("publishes the step 13 report tools with the right annotations and a plain run code", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    // Starts a new run every call: not read-only, not destructive, not idempotent.
    expect(byName.get("start_sales_report")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("get_report_status")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // Not read-only, so hosts ask the user before running it.
    expect(byName.get("approve_report")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // A run code is a short plain code, never anything JWT-shaped (no dots, 10 characters).
    for (const name of ["get_report_status", "approve_report"]) {
      const runId = byName.get(name)!.inputSchema.properties.run_id;
      expect(runId.pattern).toBe("^[A-Za-z0-9]{10}$");
      expect(Object.keys(byName.get(name)!.inputSchema.properties)).toEqual(["run_id"]);
    }
    // Step 20: plus the two-call fallback's code, for the cost confirmation of a year-long report.
    expect(Object.keys(byName.get("start_sales_report")!.inputSchema.properties)).toEqual(["year", "confirmation_code"]);
  });

  it("publishes the step 14 task tools with the right annotations, a plain run code and short plain codes", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any; _meta?: any }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    // Starts a new report every call: not read-only, not destructive, not idempotent.
    expect(byName.get("generate_sales_report")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("view_report_progress")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    const gen = byName.get("generate_sales_report")!.inputSchema;
    expect(Object.keys(gen.properties).sort()).toEqual(["confirmation_code", "months", "year"]);
    expect(gen.properties.months).toMatchObject({ minimum: 1, maximum: 24 });
    // The fallback's confirmation code: capitals, digits and one dash, never JWT-shaped (no dots).
    expect(gen.properties.confirmation_code.pattern).not.toContain("\\.");
    expect(byName.get("view_report_progress")!.inputSchema.properties.run_id.pattern).toBe("^[A-Za-z0-9]{10}$");
    // The step 14 fallback for cancelling: destructive (it stops a report for
    // good) but idempotent (cancelling again changes nothing), with the same
    // short run code as the other fallback tools.
    expect(byName.get("cancel_report")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    // Step 16: plus the two-call fallback's short code, never JWT-shaped.
    expect(Object.keys(byName.get("cancel_report")!.inputSchema.properties)).toEqual(["run_id", "confirmation_code"]);
    expect(byName.get("cancel_report")!.inputSchema.properties.confirmation_code.pattern).not.toContain("\\.");
    expect(byName.get("cancel_report")!.inputSchema.properties.run_id.pattern).toBe("^[A-Za-z0-9]{10}$");
    expect(byName.get("cancel_report")!.inputSchema.required).toEqual(["run_id"]);
    for (const name of ["generate_sales_report", "view_report_progress"]) expect(byName.get(name)?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
  });

  // ChatGPT's permission prompt flagged a description as a "Suspicious
  // Instruction" (trying to set the call's risk level). Annotations carry how
  // a call should be treated; a description only says what the tool does, who
  // may use it and what it refuses.
  it("keeps every tool description and title free of wording aimed at a client's risk or safety checks", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; title?: string; description?: string }[];
    expect(tools.length).toBeGreaterThan(20);
    for (const tool of tools) {
      for (const text of [tool.description ?? "", tool.title ?? ""]) {
        expect(text, tool.name).not.toMatch(/\b(risk|classifier|label|ignore)/i);
        expect(text, tool.name).not.toMatch(/\b(LOW|HIGH)\b/);
      }
    }
  });

  it("describes the step 13 and 14 tools as facts, with no instructions to the model about how to treat the call", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; description: string }[];
    const byName = new Map(tools.map((t) => [t.name, t.description]));
    for (const name of ["start_sales_report", "get_report_status", "approve_report", "generate_sales_report", "view_report_progress", "cancel_report", "remove_member", ...STEP_15_TOOLS]) {
      const description = byName.get(name)!;
      expect(description, name).toBeTruthy();
      expect(description, name).not.toMatch(/confirm with the user|you must|\bdon't\b|\bdo not\b|use this (only|when)|before calling|stop checking/i);
    }
  });

  // Step 15: the new and changed tools say only what they do, who may use
  // them and what they refuse: no instructions to the model at all.
  it("describes the step 15 event tools and the changed create_order as facts only", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; title: string; description: string }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of STEP_15_TOOLS) {
      const tool = byName.get(name);
      expect(tool, name).toBeTruthy();
      for (const text of [tool!.description, tool!.title]) {
        expect(text, name).not.toMatch(/\b(use|call) (this|it|the tool)\b|\bwhen the user\b|\bconfirm (before|with)\b|\bcall (again|it again)|\buntil\b.*\btrue\b|\bignore\b|\brisk|\blabel|\bsafe to\b|\bnever call\b|\byou (should|must|can)\b|\bask (the user|them)\b(?! to confirm in a form)|\bdon't\b|\bdo not\b|\btell the user\b|\binstead\b/i);
      }
    }
  });

  // Step 16: every tool whose confirmation or description changed says only
  // what it does, who may use it and what it refuses, and takes a short plain
  // confirmation_code (never JWT-shaped) for the two-call fallback.
  it("describes the step 16 confirmed tools as facts only, each with a plain confirmation_code", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; title: string; description: string; inputSchema: any }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of STEP_16_TOOLS) {
      const tool = byName.get(name);
      expect(tool, name).toBeTruthy();
      for (const text of [tool!.description, tool!.title]) {
        expect(text, name).not.toMatch(/\b(use|call) (this|it|the tool)\b|\bwhen the user\b|\bconfirm (before|with)\b|\bcall (again|it again)|\buntil\b.*\btrue\b|\bignore\b|\brisk|\blabel|\bsafe to\b|\bnever call\b|\byou (should|must|can)\b|\bask (the user|them)\b(?! to confirm in a form)|\bdon't\b|\bdo not\b|\btell the user\b|\binstead\b|\bpassword|\btoken\b/i);
      }
      const code = tool!.inputSchema.properties.confirmation_code;
      expect(code, name).toBeTruthy();
      expect(code.pattern, name).toBe("^[0-9A-Z]{1,10}-[0-9A-Z]{26}$");
      expect(tool!.inputSchema.required ?? [], name).not.toContain("confirmation_code");
    }
  });

  it("publishes the step 15 event tools with the right annotations and plain codes", async () => {
    const tools = (await rpc(who, "tools/list")).result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    expect(byName.get("list_recent_events")?.annotations).toEqual(readOnly);
    expect(byName.get("list_event_subscriptions")?.annotations).toEqual(readOnly);
    expect(byName.get("set_monthly_sales_threshold")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // Reaches an outside URL: open world. Renewing is the same call again: idempotent.
    expect(byName.get("subscribe_event_webhook")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    // Removes a subscription: destructive, and confirmed in a sealed form.
    expect(byName.get("unsubscribe_event_webhook")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(byName.get("create_order")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    const subId = byName.get("unsubscribe_event_webhook")!.inputSchema.properties.subscription_id;
    expect(subId.pattern).not.toContain("\\.");
    expect(Object.keys(byName.get("unsubscribe_event_webhook")!.inputSchema.properties)).toEqual(["subscription_id", "confirmation_code"]);
    expect(Object.keys(byName.get("subscribe_event_webhook")!.inputSchema.properties).sort()).toEqual(["event", "url"]);
    // No tool takes a company or user ID.
    for (const name of STEP_15_TOOLS) {
      const props = Object.keys(byName.get(name)!.inputSchema.properties ?? {});
      expect(props.some((p) => /org|company|user/i.test(p)), name).toBe(false);
    }
  });
});

const STEP_16_TOOLS = ["clear_draft", "submit_draft", "cancel_report", "unsubscribe_event_webhook", "remove_member", "add_policy_document", "update_company_playbook"];
const STEP_15_TOOLS = ["list_recent_events", "set_monthly_sales_threshold", "subscribe_event_webhook", "list_event_subscriptions", "unsubscribe_event_webhook", "create_order"];
