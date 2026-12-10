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
});
