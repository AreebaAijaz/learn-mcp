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
});
