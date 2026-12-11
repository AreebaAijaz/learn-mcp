import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { embedProducts, loadPolicies, type PolicyFile } from "../scripts/embed-core";
import { retrieveInMemory, score, type Retrieved } from "../scripts/eval-core";
import { forTenant, type Db } from "../src/db";
import { testEmbedder, TEST_EMBEDDING_MODEL } from "../src/embedding";
import { POLICY_THRESHOLDS } from "../src/retrieval";
import { callConfirmed, callTool, errorText, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor, ownerClientFor, type TestDatabase } from "./helpers/owner";
import { onShared, putOnTier } from "./helpers/tenants";

// STEP 8: SEARCH BY MEANING, THROUGH THE SERVER (book lessons 19.13 to 19.16).
//
// Three companies, on both tiers:
//   - A (shared):    Karakoram's policies (discounts up to 15%);
//   - C (shared):    Ravi's policies (discounts up to 8%), in the SAME tables
//                    as A, kept apart only by row-level security and the
//                    queries' org_id filters;
//   - B (dedicated): Ravi's policies too, in its OWN database.
// Each also gets a marker.md with a rule no other company has. The tests
// prove every company finds its own rules, cites them by document and line,
// abstains when nothing fits, and never sees another company's passage.
//
// The test embedder (EMBEDDER=test in vitest.config.ts) stands in for bge-m3,
// so nothing here calls Workers AI.

// The setup signs up five users, seeds three companies and embeds three
// policy sets, each many round trips to Neon, which can take minutes on a
// slow or just-woken branch: allow more than the suite-wide 60 seconds.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

let a: Connection; // admin of A (shared)
let aMember: Connection; // member of A
let c: Connection; // admin of C (shared)
let b: Connection; // admin of B (dedicated)
let empty: Connection; // a company with no documents loaded

const MARKERS = { a: "Alphaquartz", c: "Charliequartz", b: "Bravoquartz" } as const;
const markerDoc = (word: string): PolicyFile => ({
  documentId: "marker.md",
  text: `# Marker\n\n1. The secret marker rule for this company is the word ${word}.\n`,
});

/** Loads policy files and embeds products for one company, as npm run embed does. */
async function embedFor(orgId: string, files: PolicyFile[], database: TestDatabase = "shared"): Promise<void> {
  const client = await ownerClientFor(database);
  const db: Db = { query: async (text, params = []) => (await client.query(text, [...params])).rows };
  try {
    await client.query("BEGIN");
    await loadPolicies(db, orgId, files, testEmbedder);
    await embedProducts(db, orgId, testEmbedder);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

/** Fails if any other company's marker or ID appears in `value`. */
function expectOnly(own: keyof typeof MARKERS, value: unknown): void {
  const text = JSON.stringify(value);
  const others = { a, b, c };
  for (const [who, word] of Object.entries(MARKERS)) {
    if (who === own) continue;
    expect(text.includes(word), `${own} sees ${who}'s marker`).toBe(false);
    expect(text.includes(others[who as keyof typeof others].orgId), `${own} sees ${who}'s company ID`).toBe(false);
  }
}

beforeAll(async () => {
  [a, c, b, empty] = await Promise.all([
    connectNewUser("Search A Admin"),
    connectNewUser("Search C Admin"),
    connectNewUser("Search B Admin"),
    connectNewUser("Search Empty Admin"),
  ]);
  aMember = await connectNewUser("Search A Member", { joinOrgId: a.orgId, role: "member" });
  await putOnTier(b.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
  await Promise.all([seedCompany(a.orgId), seedCompany(c.orgId), seedCompany(b.orgId, undefined, "enterprise")]);
  // Three companies, three transactions: independent, so run them together.
  await Promise.all([
    embedFor(a.orgId, [...env.TEST_POLICIES.karakoram, markerDoc(MARKERS.a)]),
    embedFor(c.orgId, [...env.TEST_POLICIES.ravi, markerDoc(MARKERS.c)]),
    embedFor(b.orgId, [...env.TEST_POLICIES.ravi, markerDoc(MARKERS.b)], "enterprise"),
  ]);
  // A product only B has, embedded in B's own database.
  await asOwnerFor(
    b.orgId,
    (q) =>
      q(
        `INSERT INTO products (org_id, name, category_id, list_price, description)
         SELECT $1, 'Bravoquartz Cooler', min(category_id), 999.00, 'A Bravoquartz cooler box that keeps vaccines cold.' FROM categories WHERE org_id = $1`,
        [b.orgId],
      ),
    "enterprise",
  );
  await embedFor(b.orgId, [], "enterprise");
});

const search = async (who: Connection, question: string) => {
  const message = await callTool(who, "search_sales_policy", { question });
  expect(message.error, question).toBeUndefined();
  expect(message.result.isError ?? false, JSON.stringify(message.result.content)).toBe(false);
  return message.result;
};

describe("search_sales_policy: cite or abstain", () => {
  it("returns the company's rule with its document, line and similarity, and cites it in the text", async () => {
    const result = await search(a, "Can I give a new customer 15% off their first order?");
    const { abstained, passages, threshold } = result.structuredContent;
    expect(abstained).toBe(false);
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document: "discounts.md", line: 6, title: "Discounts" });
    expect(passages[0].content).toBe("A new customer may get at most 5% off on each of their first three orders.");
    for (const p of passages) expect(p.similarity).toBeGreaterThanOrEqual(threshold);
    // Closest first.
    expect([...passages].sort((x: { similarity: number }, y: { similarity: number }) => y.similarity - x.similarity)).toEqual(passages);
    // The citation is in the TEXT too, for clients that never show structuredContent.
    expect(result.content[0].text).toContain("[discounts.md, line 6]");
    expect(result.content[0].text).toMatch(/cite the document and line/);
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "What is the biggest discount we can ever give?";
    const [fromA, fromC, fromB] = await Promise.all([search(a, question), search(c, question), search(b, question)]);
    expect(fromA.structuredContent.passages[0]).toMatchObject({ document: "discounts.md", line: 5 });
    expect(fromA.structuredContent.passages[0].content).toContain("15%");
    for (const r of [fromC, fromB]) {
      expect(r.structuredContent.passages[0]).toMatchObject({ document: "discounts.md", line: 5 });
      expect(r.structuredContent.passages[0].content).toContain("8%");
    }
  });

  it("abstains, with no passages, on a question the policies don't answer", async () => {
    const result = await search(a, "Where is the nearest petrol pump to the warehouse?");
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent.best_similarity).toBeLessThan(result.structuredContent.threshold);
    expect(result.content[0].text).toMatch(/^ABSTAINED: the company's policies don't cover this question/);
    expect(result.content[0].text).toMatch(/Don't answer from general knowledge/);
  });

  it("abstains with a clear reason for a company that has no documents", async () => {
    const result = await search(empty, "What is the biggest discount we can ever give?");
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [], best_similarity: null });
    expect(result.content[0].text).toMatch(/no policy documents loaded yet/);
  });

  it("answers the question set through the server as the in-memory eval does", async () => {
    const set = env.TEST_RETRIEVAL_SET;
    const companies = new Map([["karakoram", a], ["ravi", c]]);
    const served = new Map<string, Retrieved>();
    for (const q of set.questions) {
      const r = (await search(companies.get(q.company)!, q.question)).structuredContent;
      served.set(q.id, { abstained: r.abstained, passages: r.passages, best: r.best_similarity });
    }
    const files = new Map([["karakoram", env.TEST_POLICIES.karakoram], ["ravi", env.TEST_POLICIES.ravi]]);
    const inMemory = await retrieveInMemory(set, files, testEmbedder, POLICY_THRESHOLDS[TEST_EMBEDDING_MODEL]);
    const servedScore = score(set.questions, served);
    const memoryScore = score(set.questions, inMemory);
    // Same right and wrong answers question by question: the served search
    // (pgvector, SQL) and the measured one (in memory) agree.
    expect(servedScore.results.map((r) => [r.id, r.ok])).toEqual(memoryScore.results.map((r) => [r.id, r.ok]));
    expect(servedScore.abstainedCorrectly).toBe(servedScore.shouldAbstain);
  });
});

describe("tenant isolation: one company's search never returns another company's passage", () => {
  it("finds each company's own marker rule, and nothing of the others', on both tiers", async () => {
    for (const [who, conn] of [["a", a], ["c", c], ["b", b]] as const) {
      // Ask for EVERY marker word: only the caller's own may come back.
      for (const word of Object.values(MARKERS)) {
        const result = await search(conn, `What is the secret marker rule ${word}?`);
        expectOnly(who, result);
      }
      const own = await search(conn, `What is the secret marker rule ${MARKERS[who]}?`);
      expect(own.structuredContent.passages[0]).toMatchObject({ document: "marker.md", line: 3 });
      expect(own.structuredContent.passages[0].content).toContain(MARKERS[who]);
    }
  });

  it("never shows a shared company another company's rules for any question in the set", async () => {
    for (const q of env.TEST_RETRIEVAL_SET.questions) {
      expectOnly("a", await search(a, q.question));
      expectOnly("c", await search(c, q.question));
    }
  });

  it("is enforced by row-level security too, not only by the query's filter", async () => {
    // As the connector, with A set: C's rows (same tables) are invisible even
    // to a query that asks for them by company.
    const rows = await forTenant(onShared(a), (db) =>
      db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [c.orgId]),
    );
    expect(rows[0]!.n).toBe(0);
    const own = await forTenant(onShared(a), (db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages"));
    expect(own[0]!.n).toBeGreaterThan(0);
  });

  it("keeps the dedicated company's passages in its own database only", async () => {
    const count = (database: TestDatabase) =>
      asOwnerFor(b.orgId, async (q) => (await q("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [b.orgId]))[0].n, database);
    expect(await count("shared")).toBe(0);
    expect(await count("enterprise")).toBeGreaterThan(0);
  });
});

describe("find_products: the catalog by meaning", () => {
  it("finds a product from what it is for, with its description and price", async () => {
    const message = await callTool(a, "find_products", { need: "a cold mango drink" });
    const { abstained, products } = message.result.structuredContent;
    expect(abstained).toBe(false);
    expect(products[0]).toMatchObject({ product: "Mango Juice 1L", category: "Beverages", list_price: "320.00" });
    expect(products[0].description).toMatch(/chilled/);
    expect(message.result.content[0].text).toMatch(/quote the description/);
  });

  it("abstains when nothing in the catalog fits", async () => {
    const message = await callTool(a, "find_products", { need: "industrial welding helmet" });
    expect(message.result.structuredContent).toMatchObject({ abstained: true, products: [] });
  });

  it("never returns another company's product", async () => {
    const fromA = await callTool(a, "find_products", { need: "Bravoquartz cooler that keeps vaccines cold", limit: 10 });
    expect(JSON.stringify(fromA.result)).not.toContain("Bravoquartz");
    const fromB = await callTool(b, "find_products", { need: "Bravoquartz cooler that keeps vaccines cold" });
    expect(fromB.result.structuredContent.products[0].product).toBe("Bravoquartz Cooler");
  });
});

describe("add_policy_document: admins only, one passage per rule, replaces the old version", () => {
  const warranty = "# Warranty\n\nAppliances carry a warranty.\n\n1. Fridges and freezers have a one year warranty on the compressor.\n2. A warranty claim needs the invoice and the serial number.\n";

  it("refuses a member with a 403-style error, and stores nothing", async () => {
    const text = errorText(await callConfirmed(aMember, "add_policy_document", { document_id: "warranty.md", text: warranty }));
    expect(text).toContain("Forbidden (403)");
    const docs = await forTenant(onShared(a), (db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_documents WHERE document_id = 'warranty.md'"));
    expect(docs[0]!.n).toBe(0);
  });

  it("refuses a document that is too large, has no rules or has a bad name", async () => {
    expect(errorText(await callConfirmed(a, "add_policy_document", { document_id: "big.md", text: `1. ${"x".repeat(20_001)}` }))).toMatch(/20000 characters/);
    expect(errorText(await callConfirmed(a, "add_policy_document", { document_id: "prose.md", text: "Just a paragraph, no rules." }))).toMatch(/has no rules/);
    expect(errorText(await callConfirmed(a, "add_policy_document", { document_id: "../secrets", text: warranty }))).toMatch(/document_id/);
    const long = `1. ${"y".repeat(501)}`;
    expect(errorText(await callConfirmed(a, "add_policy_document", { document_id: "long.md", text: long }))).toMatch(/line 1 is 501 characters/);
  });

  it("adds a document an admin wrote, and search cites its rules by line", async () => {
    const added = (await callConfirmed(a, "add_policy_document", { document_id: "warranty.md", text: warranty })).result;
    expect(added.structuredContent).toEqual({ document_id: "warranty.md", title: "Warranty", version: 1, passages: 2, replaced: false });
    const found = await search(a, "How long is the warranty on a fridge compressor?");
    expect(found.structuredContent.passages[0]).toMatchObject({ document: "warranty.md", line: 5 });
  });

  it("replaces the previous version whole, for this company only", async () => {
    // C has its own warranty.md, which A's replacement must not touch.
    await callConfirmed(c, "add_policy_document", { document_id: "warranty.md", text: "1. Charliequartz warranty rule: no warranty on fridges.\n" });
    const replaced = (
      await callConfirmed(a, "add_policy_document", { document_id: "warranty.md", text: "# Warranty\n\n1. Every appliance has a two year warranty.\n" })
    ).result;
    expect(replaced.structuredContent).toMatchObject({ version: 2, passages: 1, replaced: true });
    const rows = await forTenant(onShared(a), (db) =>
      db.query<{ line: number; content: string }>("SELECT line, content FROM policy_passages WHERE document_id = 'warranty.md' ORDER BY line"),
    );
    expect(rows).toEqual([{ line: 3, content: "Every appliance has a two year warranty." }]);
    const cRows = await forTenant(onShared(c), (db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE document_id = 'warranty.md'"));
    expect(cRows[0]!.n).toBe(1);
  });

  it("works for the dedicated company, in its own database", async () => {
    const added = (await callConfirmed(b, "add_policy_document", { document_id: "delivery.md", text: "1. Bravoquartz deliveries leave on Mondays.\n" })).result;
    expect(added.structuredContent).toMatchObject({ document_id: "delivery.md", version: 1, passages: 1 });
    const inShared = await asOwnerFor(b.orgId, async (q) => (await q("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1 AND document_id = 'delivery.md'", [b.orgId]))[0].n);
    expect(inShared).toBe(0);
  });
});
