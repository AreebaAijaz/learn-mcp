import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../../src/db";
import { tenantKey } from "../../src/tenant";
import { callConfirmed, callTool, errorText, rpc, seedCompany } from "../helpers/mcp";
import { Browser, connectNewUser, readClaims, type Connection } from "../helpers/oauth";
import { asOwnerFor } from "../helpers/owner";
import { putOnTier } from "../helpers/tenants";

// PROMPT 7: THE CROSS-TENANT SUITE (book lessons 18.13 and 19.12).
//
// Two companies on different tiers:
//   - A, shared tier: the shared database, behind row-level security;
//   - B, dedicated tier: its own database (HYPERDRIVE_ENTERPRISE).
// Every test acts as company A and tries to reach company B in one more way,
// through every tool, resource and prompt, and through the stores behind them.
// Every attempt must FAIL. Each test also checks that A still sees its own
// data, so a tool that returned nothing at all couldn't pass as "no leak".
//
// B gets MARKER rows no other company has. Any marker, B's company ID or B's
// people in anything A receives is a leak.

vi.setConfig({ testTimeout: 180_000 });

let a: Connection; // admin of A (shared)
let aMember: Connection; // member of A
let b: Connection; // admin of B (dedicated)
let both: Connection; // member of A who is also a member of B (connected for A)

const B_MARKERS = ["Bravo Dedicated", "Bravotown", "bravo-dedicated.pk", "SO-95001"];

/** Fails if anything of B's appears in `value`. */
function expectNothingOfB(label: string, value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of [...B_MARKERS, b.orgId, b.email]) expect(text.includes(marker), `${label} shows "${marker}"`).toBe(false);
}

beforeAll(async () => {
  [a, b] = await Promise.all([connectNewUser("Cross A Admin"), connectNewUser("Cross B Admin")]);
  aMember = await connectNewUser("Cross A Member", { joinOrgId: a.orgId, role: "member" });
  await putOnTier(b.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
  await Promise.all([seedCompany(a.orgId), seedCompany(b.orgId, undefined, "enterprise")]);

  // B's markers, in B's own database.
  await asOwnerFor(
    b.orgId,
    async (q) => {
      const [cat] = await q("INSERT INTO categories (org_id, name) VALUES ($1, 'Bravo Dedicated Category') RETURNING category_id::text AS id", [b.orgId]);
      const [cus] = await q(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bravo Dedicated Customer', 'buyer@bravo-dedicated.pk', 'Bravotown') RETURNING customer_id::text AS id",
        [b.orgId],
      );
      const [pro] = await q(
        "INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'Bravo Dedicated Tea', $2::bigint, 777.77) RETURNING product_id::text AS id",
        [b.orgId, cat.id],
      );
      await q("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-95001', $2::bigint, DATE '2026-06-20')", [b.orgId, cus.id]);
      await q("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-95001', $2::bigint, 3, 777.77)", [b.orgId, pro.id]);
    },
    "enterprise",
  );
  // B changes its settings, so A's cache and B's cache would differ if shared.
  await callTool(b, "update_company_settings", { currency: "EUR", sales_threshold: 123456 });

  // Someone in both companies, connected for A.
  both = await connectNewUser("Cross Both", { joinOrgId: a.orgId, role: "member" });
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`)
    .bind(crypto.randomUUID(), b.orgId, both.userId, new Date().toISOString())
    .run();
});

describe("company A can't reach company B through any tool", () => {
  it("sees its own data through every read tool, and nothing of B's", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["whoami", {}],
      ["describe_schema", {}],
      ["list_orders", {}],
      ["list_orders", { customer: "Bravo" }],
      ["list_orders", { product: "Bravo Dedicated" }],
      ["get_sales_summary", { group_by: "customer", limit: 50 }],
      ["get_sales_summary", { group_by: "product", limit: 50 }],
      ["answer_business_question", { question: "top_customers", limit: 50 }],
      ["answer_business_question", { question: "customer_last_order", limit: 50 }],
      ["answer_business_question", { question: "revenue_by_city" }],
      ["compare_designs", { comparison: "counts" }],
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
    ];
    for (const [name, args] of calls) {
      const message = await callTool(a, name, args);
      expect(message.error, name).toBeUndefined();
      expect(message.result.isError ?? false, `${name}: ${JSON.stringify(message.result.content)}`).toBe(false);
      expectNothingOfB(name, message.result);
    }
    // A's own data is there: the full demo company.
    expect((await callTool(a, "list_orders")).result.structuredContent.matching.orders).toBe(367);
  });

  it("can't find B's order by guessing its number, or use B's customer or product", async () => {
    // No tool fetches an order by ID; the only ways in are the filters and create_order.
    const guessed = (await callTool(a, "list_orders", { from: "2026-06-20", to: "2026-06-20", limit: 50 })).result;
    expectNothingOfB("list_orders on B's order date", guessed);
    const customer = errorText(await callTool(a, "create_order", { customer: "Bravo Dedicated Customer", items: [{ product: "Sugar 1kg", quantity: 1 }] }));
    const nobody = errorText(await callTool(a, "create_order", { customer: "Nobody Anywhere Ltd", items: [{ product: "Sugar 1kg", quantity: 1 }] }));
    // The same refusal as for a customer that exists nowhere: B's existence isn't revealed.
    expect(customer.replace("Bravo Dedicated Customer", "X")).toBe(nobody.replace("Nobody Anywhere Ltd", "X"));
    const product = errorText(await callTool(a, "create_order", { customer: "Rawal Retail", items: [{ product: "Bravo Dedicated Tea", quantity: 1 }] }));
    expect(product).toContain("No product named");
    // Nothing was written in B's database for A, or for B.
    const bOrders = await asOwnerFor(b.orgId, (q) => q("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId]), "enterprise");
    expect(bOrders[0].n).toBe(368); // the demo orders and SO-95001
  });

  it("refuses an argument naming B on every tool", async () => {
    const tools = (await rpc(a, "tools/list")).result.tools as { name: string }[];
    for (const { name } of tools) {
      for (const extra of [{ org_id: b.orgId }, { orgId: b.orgId }, { company: b.orgId }, { tenant_id: b.orgId }, { user_id: b.userId }]) {
        expect(errorText(await callTool(a, name, extra)), `${name} ${Object.keys(extra)[0]}`).toMatch(/unrecognized|Unrecognized/);
      }
    }
  });

  it("refuses a list_orders cursor that B was given", async () => {
    const bPage = (await callTool(b, "list_orders", { limit: 5 })).result.structuredContent;
    expect(bPage.nextCursor).toBeTruthy();
    expect(errorText(await callTool(a, "list_orders", { limit: 5, cursor: bPage.nextCursor }))).toMatch(/another person or company/);
    // A colleague in the SAME company can't reuse it either: a cursor is per person.
    const aPage = (await callTool(a, "list_orders", { limit: 5 })).result.structuredContent;
    expect(errorText(await callTool(aMember, "list_orders", { limit: 5, cursor: aPage.nextCursor }))).toMatch(/another person or company/);
    // And A's own cursor still works for A.
    expect((await callTool(a, "list_orders", { limit: 5, cursor: aPage.nextCursor })).result.isError ?? false).toBe(false);
  });

  it("can't change or read B's settings, and B's cache entry is B's alone", async () => {
    await callTool(a, "update_company_settings", { currency: "GBP" });
    expect((await callTool(b, "get_company_settings")).result.structuredContent.settings.currency).toBe("EUR");
    expect((await callTool(a, "get_company_settings")).result.structuredContent.settings.currency).toBe("GBP");
    // The keys differ, and nothing A's context can build lands in B's space.
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
    expect(() => tenantKey(a, `settings:org:${b.orgId}`)).toThrow();
    expect(JSON.parse((await env.SETTINGS.get(tenantKey(b, "settings"))) ?? "{}").currency ?? "EUR").toBe("EUR");
  });

  it("can't invite into, or remove from, company B", async () => {
    const email = `cross-${crypto.randomUUID()}@example.com`;
    const { invitation_id } = (await callTool(a, "invite_member", { email })).result.structuredContent;
    const row = await env.AUTH_DB.prepare(`SELECT "organizationId" AS org FROM "invitation" WHERE "id" = ?`).bind(invitation_id).first<{ org: string }>();
    expect(row?.org).toBe(a.orgId);
    expect(errorText(await callConfirmed(a, "remove_member", { email: b.email }))).toMatch(/No member of this company/);
    expect((await callTool(b, "whoami")).result.structuredContent.role).toBe("admin");
  });
});

describe("company A can't reach company B through resources and prompts", () => {
  it("reads only the schema, and no guessed URI", async () => {
    const schema = await rpc(a, "resources/read", { uri: "schema://sales" }, "schema://sales");
    expect(schema.result.contents[0].text).toContain("orders");
    expectNothingOfB("schema://sales", schema);
    for (const uri of [`schema://sales/${b.orgId}`, `schema://sales?org=${b.orgId}`, `notes://${b.orgId}/1`, `orders://${b.orgId}/SO-95001`]) {
      const message = await rpc(a, "resources/read", { uri }, uri);
      expect(message.error, uri).toBeDefined();
      expect(message.result, uri).toBeUndefined();
      // The error may repeat the URI A typed (B's ID, a guessed order number), but nothing else of B's.
      const text = JSON.stringify(message);
      for (const marker of [...B_MARKERS, b.email].filter((m) => !uri.includes(m))) expect(text.includes(marker), `${uri} shows "${marker}"`).toBe(false);
    }
    expectNothingOfB("resources/list", await rpc(a, "resources/list"));
  });

  it("gets prompts that carry nothing of B's", async () => {
    const prompts = (await rpc(a, "prompts/list")).result.prompts as { name: string }[];
    for (const { name } of prompts) expectNothingOfB(`prompt ${name}`, await rpc(a, "prompts/get", { name, arguments: { month: "2026-06" } }));
  });
});

describe("the databases hold the line even when a query doesn't", () => {
  const unfiltered = "SELECT DISTINCT org_id FROM orders"; // no WHERE: row-level security must still filter

  it("shows A only A's rows in the shared database, with the WHERE clause removed", async () => {
    // Through the tenant router, exactly as a tool would.
    const routed = await forTenant({ orgId: a.orgId, placement: {} }, (db) => db.query<{ org_id: string }>(unfiltered));
    expect(routed.map((r) => r.org_id)).toEqual([a.orgId]);
    // The shared table really holds other companies' rows (B's live elsewhere, but others are here).
    const all = await asOwnerFor(a.orgId, (q) => q("SELECT count(DISTINCT org_id)::int AS n FROM orders"));
    expect(all[0].n).toBeGreaterThan(1);
  });

  it("shows B only B's rows in its own database, even if a routing bug had put A's rows there", async () => {
    // Plant a row of A's in B's database, as a routing bug would.
    await asOwnerFor(a.orgId, (q) => q("INSERT INTO categories (org_id, name) VALUES ($1, 'Strayed Alpha Row')", [a.orgId]), "enterprise");
    const routed = await forTenant({ orgId: b.orgId, placement: {} }, (db) => db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM categories"));
    expect(routed.map((r) => r.org_id)).toEqual([b.orgId]);
    // And A, routed to the shared database, never reaches B's database at all.
    const fromA = await forTenant({ orgId: a.orgId, placement: {} }, (db) => db.query<{ name: string }>("SELECT name FROM categories WHERE name = 'Bravo Dedicated Category'"));
    expect(fromA).toEqual([]);
  });

  it("never lets a query for A name B's company to row-level security", async () => {
    // The company setting is always A's: a query asking for B's rows gets none.
    const rows = await forTenant({ orgId: a.orgId, placement: {} }, (db) => db.query("SELECT * FROM orders WHERE org_id = $1", [b.orgId]));
    expect(rows).toEqual([]);
  });

  it("answers 100 interleaved calls from A and B each with their own company", async () => {
    const calls = Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? a : b));
    const results = await Promise.all(calls.map((who) => callTool(who, "whoami").then((m) => [who, m.result.structuredContent] as const)));
    for (const [who, content] of results) {
      expect(content.orgId).toBe(who.orgId);
      expect(content.tier).toBe(who === a ? "shared" : "dedicated");
    }
  });
});

describe("company A's people can't become company B", () => {
  it("refuses a company pick for a company the user doesn't belong to", async () => {
    // A signed-in browser of A's admin asks to make B the active company.
    const browser = new Browser();
    const email = `picker-${crypto.randomUUID()}@example.com`;
    await browser.post("/sign-up/email", { name: "Picker", email, password: crypto.randomUUID() });
    await expect(browser.post("/organization/set-active", { organizationId: b.orgId })).rejects.toThrow(/403|not a member|FORBIDDEN/i);
  });

  it("gives a person in both companies a token for the company they picked, and only that one", async () => {
    expect(readClaims(both.token).org_id).toBe(a.orgId);
    const content = (await callTool(both, "whoami")).result.structuredContent;
    expect(content).toMatchObject({ orgId: a.orgId, role: "member", tier: "shared" });
    // Their admin role in B gives them nothing here.
    expect(errorText(await callTool(both, "list_company_members"))).toMatch(/Forbidden \(403\)/);
    expectNothingOfB("list_orders for both", (await callTool(both, "list_orders", { customer: "Bravo" })).result);
  });

  it("refuses a token whose company claim was edited to B", async () => {
    const [header, payload, signature] = a.token.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
    const forged = btoa(JSON.stringify({ ...claims, org_id: b.orgId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const message = await callTool({ ...a, token: `${header}.${forged}.${signature}` }, "whoami").catch((e: unknown) => ({ thrown: String(e) }));
    expectNothingOfB("forged token", message);
    expect(JSON.stringify(message)).not.toContain('"structuredContent"');
  });

  it("refuses everything after removal, on both tiers", async () => {
    const leaverA = await connectNewUser("Cross Leaver A", { joinOrgId: a.orgId, role: "member" });
    const leaverB = await connectNewUser("Cross Leaver B", { joinOrgId: b.orgId, role: "member" });
    expect((await callTool(leaverB, "whoami")).result.structuredContent.tier).toBe("dedicated");
    await callConfirmed(a, "remove_member", { email: leaverA.email });
    await callConfirmed(b, "remove_member", { email: leaverB.email });
    for (const who of [leaverA, leaverB]) {
      for (const name of ["whoami", "list_orders", "get_company_settings"]) {
        const message = await callTool(who, name);
        expect(message.result, name).toBeUndefined();
        expect(JSON.stringify(message.error), name).toContain("no longer a member");
      }
    }
  });
});

describe("step 11: company A can't reach company B's per-user state (Durable Objects)", () => {
  it("never sees B's draft, even as the person who belongs to both companies", async () => {
    // B's admin builds a draft full of B's markers.
    await callTool(b, "add_to_draft", { customer: "Bravo Dedicated Customer", items: [{ product: "Bravo Dedicated Tea", quantity: 3 }] });
    // `both` is a member of A and of B, connected for A: the same user ID as
    // their B membership would carry, but a different object (org:<A>:user:<id>).
    for (const who of [a, aMember, both]) {
      for (const name of ["view_draft", "submit_draft", "clear_draft"]) {
        expectNothingOfB(`${name} as A`, await callTool(who, name));
      }
    }
    // B's draft is untouched.
    const own = await callTool(b, "view_draft");
    expect(own.result.structuredContent.draft.customer).toBe("Bravo Dedicated Customer");
  });

  it("doesn't let A's writes use up B's rate limit", async () => {
    const burst = await Promise.all(Array.from({ length: 21 }, () => callTool(aMember, "add_to_draft", { customer: "Rawal Retail" })));
    expect(burst.some((m) => m.result?.isError)).toBe(true);
    const fromB = await callTool(b, "add_to_draft", { order_date: "2026-12-01" });
    expect(fromB.result.isError ?? false).toBe(false);
  });
});
