import { beforeAll, describe, expect, it, vi } from "vitest";
import { rpc } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// Skills over MCP (step 10): the shared monthly-sales-review skill, over MCP
// through the Worker, exactly as Claude or ChatGPT would ask for it.

vi.setConfig({ testTimeout: 120_000 });

const BASE = "skill://stockroom/";
const REVIEW = `${BASE}monthly-sales-review/SKILL.md`;
const TEMPLATE = `${BASE}monthly-sales-review/references/report-template.md`;

let a: Connection; // admin of company A
let b: Connection; // admin of company B

beforeAll(async () => {
  [a, b] = await Promise.all([connectNewUser("Skills Admin A"), connectNewUser("Skills Admin B")]);
});

/** sha256:<hex> of a text's UTF-8 bytes, as the extension publishes digests. */
async function digestOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(hash)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

// `any`: raw JSON-RPC results off the wire.
const skillsOf = async (who: Connection): Promise<any[]> => (await rpc(who, "skills/list")).result.skills;
const read = async (who: Connection, uri: string): Promise<any> => rpc(who, "resources/read", { uri }, uri);

describe("the skills capability", () => {
  it("is declared, so clients know to call skills/list", async () => {
    const message = await rpc(a, "server/discover");
    expect(message.result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
  });
});

describe("monthly-sales-review (shared skill)", () => {
  it("is listed with its frontmatter, version and every file", async () => {
    const review = (await skillsOf(a)).find((s) => s.uri === REVIEW);
    expect(review.frontmatter).toMatchObject({ name: "monthly-sales-review", metadata: { version: "1.0.0" } });
    expect(review.frontmatter.description).toMatch(/monthly sales review/i);
    expect(review.resources.map((r: { uri: string }) => r.uri).sort()).toEqual([REVIEW, TEMPLATE].sort());
  });

  it("serves each file with the digest and size the listing promised", async () => {
    const review = (await skillsOf(a)).find((s) => s.uri === REVIEW);
    for (const file of review.resources as { uri: string; digest: string; size: number }[]) {
      const text: string = (await read(a, file.uri)).result.contents[0].text;
      expect(await digestOf(text)).toBe(file.digest);
      expect(new TextEncoder().encode(text).length).toBe(file.size);
    }
  });

  it("is returned by skills/get, and an unknown skill is an error", async () => {
    expect((await rpc(a, "skills/get", { uri: REVIEW })).result.skill.uri).toBe(REVIEW);
    expect((await rpc(a, "skills/get", { uri: `${BASE}no-such-skill/SKILL.md` })).error).toBeDefined();
  });

  it("orchestrates the sales tools and both widgets, and stays read-only", async () => {
    const text: string = (await read(a, REVIEW)).result.contents[0].text;
    for (const tool of ["get_sales_summary", "list_orders", "get_company_settings", "sales chart", "orders table"]) {
      expect(text).toContain(tool);
    }
    expect(text).toMatch(/Never call `create_order`/);
  });

  it("is byte-for-byte the same for two companies and names neither", async () => {
    const [mineA, mineB] = await Promise.all([skillsOf(a), skillsOf(b)]);
    const entry = (list: any[]) => list.find((s) => s.uri === REVIEW);
    expect(entry(mineA)).toEqual(entry(mineB));
    for (const uri of [REVIEW, TEMPLATE]) {
      const [ta, tb] = await Promise.all([read(a, uri), read(b, uri)]);
      expect(ta.result.contents[0].text).toBe(tb.result.contents[0].text);
      for (const who of [a, b]) expect(ta.result.contents[0].text).not.toContain(who.orgId);
    }
  });
});

describe("tools vs. skills (prompt 6)", () => {
  // `any`: the raw tools/list result.
  let tools: Record<string, any>;
  beforeAll(async () => {
    const message = await rpc(a, "tools/list");
    tools = Object.fromEntries(message.result.tools.map((t: { name: string }) => [t.name, t]));
  });

  it("keeps every per-call rule in the tool descriptions, for clients that never load a skill", () => {
    expect(tools.list_orders.description).toMatch(/nextCursor/);
    expect(tools.list_orders.description).toMatch(/Pakistani rupees/);
    expect(tools.get_sales_summary.description).toMatch(/Pakistani rupees/);
    // Step 15: create_order's description states facts only (no instructions to the model).
    expect(tools.create_order.description).toMatch(/Each call creates a separate order/);
    // Step 16: the replacement itself is confirmed by the server (a form or a code), stated as a fact.
    expect(tools.add_policy_document.description).toMatch(/only after the admin's confirmation/);
    expect(tools.update_company_playbook.description).toMatch(/only after the admin's confirmation/);
    expect(tools.update_company_playbook.description).toMatch(/at most 20.*at most 10/);
  });

  it("leaves the multi-tool review procedure to the skill, not to any tool description", () => {
    for (const tool of Object.values(tools)) {
      expect(tool.description, tool.name).not.toMatch(/monthly-sales-review|monthly (sales )?review/i);
    }
  });

  it("points the old review_sales prompt at the skill", async () => {
    const message = await rpc(a, "prompts/get", { name: "review_sales" }, "review_sales");
    expect(message.result.messages[0].content.text).toContain("monthly-sales-review skill");
  });
});
