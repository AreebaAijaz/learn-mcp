// THE RETRIEVAL EVAL (book lesson 19.16), without Node-only imports, so the
// script and the tests score the same way.
//
// Retrieval is ranked IN MEMORY here, with the same cosine similarity pgvector
// computes (1 - <=>), the same passage texts as npm run embed, and the same
// threshold rule as search_sales_policy (src/retrieval.ts). That needs no
// database, so CI can run it with no secrets at all. test/retrieval.test.ts
// checks the served search (SQL) gives the same answers.
import { cosineSimilarity, type Embedder } from "../src/embedding.ts";
import { aboveThreshold, passageText, POLICY_TOP_K, productText, roundSimilarity, splitDocument } from "../src/retrieval.ts";
import type { PolicyFile } from "./embed-core.ts";

export type Expected = { document: string; line: number } | "abstain";

export interface EvalQuestion {
  id: string;
  company: string;
  question: string;
  expect: Expected;
}

export interface EvalSet {
  companies: Record<string, string>;
  questions: EvalQuestion[];
}

export interface Retrieved {
  abstained: boolean;
  passages: Array<{ document: string; line: number; similarity: number }>;
  /** The closest passage's similarity, even below the threshold. */
  best: number | null;
  /** The expected passage's similarity, wherever it ranked (in-memory runs only). */
  expectedSimilarity?: number | null;
}

export interface QuestionResult {
  id: string;
  expect: string;
  ok: boolean;
  got: string;
  best: number | null;
  expectedSimilarity: number | null;
}

export interface Score {
  /** Answerable questions whose expected rule came back in the top three. */
  foundInTop3: number;
  answerable: number;
  /** Off-topic questions the search abstained on. */
  abstainedCorrectly: number;
  shouldAbstain: number;
  results: QuestionResult[];
}

const cite = (p: { document: string; line: number }) => `${p.document}:${p.line}`;

/** Scores what a search returned for each question against the question set. */
export function score(questions: readonly EvalQuestion[], retrieved: ReadonlyMap<string, Retrieved>): Score {
  const results: QuestionResult[] = questions.map((q) => {
    const r = retrieved.get(q.id);
    if (!r) throw new Error(`No result for question ${q.id}.`);
    const got = r.abstained ? "abstain" : r.passages.map(cite).join(", ");
    const ok = q.expect === "abstain" ? r.abstained : r.passages.some((p) => cite(p) === cite(q.expect as { document: string; line: number }));
    return { id: q.id, expect: q.expect === "abstain" ? "abstain" : cite(q.expect), ok, got, best: r.best, expectedSimilarity: r.expectedSimilarity ?? null };
  });
  const answerable = questions.filter((q) => q.expect !== "abstain");
  const offTopic = questions.filter((q) => q.expect === "abstain");
  const okIds = new Set(results.filter((r) => r.ok).map((r) => r.id));
  return {
    foundInTop3: answerable.filter((q) => okIds.has(q.id)).length,
    answerable: answerable.length,
    abstainedCorrectly: offTopic.filter((q) => okIds.has(q.id)).length,
    shouldAbstain: offTopic.length,
    results,
  };
}

/**
 * Embeds every company's passages and every question with `embedder`, then
 * ranks in memory: the top three above `threshold`, or abstain. One embedding
 * call per company for the passages and one for all the questions.
 */
export async function retrieveInMemory(
  set: EvalSet,
  filesByCompany: ReadonlyMap<string, readonly PolicyFile[]>,
  embedder: Embedder,
  threshold: number,
): Promise<Map<string, Retrieved>> {
  const passagesByCompany = new Map<string, Array<{ document: string; line: number; vector: number[] }>>();
  for (const [company, files] of filesByCompany) {
    const rules = files.flatMap((f) => {
      const doc = splitDocument(f.documentId, f.text);
      return doc.rules.map((r) => ({ document: f.documentId, line: r.line, text: passageText(doc.title, r.content) }));
    });
    const vectors = await embedder.embed(rules.map((r) => r.text));
    passagesByCompany.set(
      company,
      rules.map((r, i) => ({ document: r.document, line: r.line, vector: vectors[i]! })),
    );
  }
  const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
  const out = new Map<string, Retrieved>();
  set.questions.forEach((q, i) => {
    const passages = passagesByCompany.get(q.company);
    if (!passages) throw new Error(`Question ${q.id} names company "${q.company}", which has no policies in the set.`);
    // Only THIS company's passages are ranked: the same scoping as the server.
    const ranked = passages
      .map((p) => ({ document: p.document, line: p.line, similarity: roundSimilarity(cosineSimilarity(questionVectors[i]!, p.vector)) }))
      .sort((a, b) => b.similarity - a.similarity || a.document.localeCompare(b.document) || a.line - b.line);
    const kept = aboveThreshold(ranked.slice(0, POLICY_TOP_K), threshold, POLICY_TOP_K);
    const expected = q.expect === "abstain" ? undefined : ranked.find((p) => cite(p) === cite(q.expect as { document: string; line: number }));
    out.set(q.id, {
      abstained: kept.length === 0,
      passages: kept,
      best: ranked[0]?.similarity ?? null,
      expectedSimilarity: expected?.similarity ?? null,
    });
  });
  return out;
}

/**
 * The thresholds that would separate this run cleanly: anything above every
 * off-topic question's best similarity and at or below every expected rule's
 * similarity. Empty (low > high) means no single threshold gets everything right.
 */
export function thresholdWindow(s: Score): { low: number | null; high: number | null } {
  const offTopic = s.results.filter((r) => r.expect === "abstain").map((r) => r.best ?? 0);
  const expected = s.results.filter((r) => r.expect !== "abstain").map((r) => r.expectedSimilarity ?? 0);
  return {
    low: offTopic.length ? Math.max(...offTopic) : null,
    high: expected.length ? Math.min(...expected) : null,
  };
}

// --- Search by words beside search by meaning (product codes) ------------------------

export interface CatalogProduct {
  name: string;
  description: string;
}

export interface CodeQuestion {
  id: string;
  query: string;
  expect: string;
}

/** Words full-text search ignores, as Postgres's 'english' configuration does. */
const STOP = new Set("a an and are as at be by do for from have in is it of on or that the this to we what with".split(" "));

/** Raw lowercase pieces, keeping codes like 950g, 1.5l and x6 whole, without stop words. */
const wordTokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9.]+/)
      .map((w) => w.replace(/^\.+|\.+$/g, ""))
      .filter((w) => w && !STOP.has(w)),
  );

/**
 * Search by words: the query's pieces found in the product's name or
 * description, each weighted by how rare it is in the catalog (log N/df), as
 * full-text ranking does. A code like 12pk counts; "in" or "the" barely do.
 */
export function rankByWords(query: string, products: readonly CatalogProduct[]): string[] {
  const q = wordTokens(query);
  const docs = products.map((p) => ({ name: p.name, words: wordTokens(productText(p.name, p.description)) }));
  const weight = (w: string) => Math.log(docs.length / Math.max(1, docs.filter((d) => d.words.has(w)).length));
  return docs
    .map((d) => ({ name: d.name, score: [...q].filter((w) => d.words.has(w)).reduce((s, w) => s + weight(w), 0) }))
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((p) => p.name);
}

/** Reciprocal rank fusion: merges two rankings without comparing their scores. */
export function mergeRankings(a: readonly string[], b: readonly string[], k = 60): string[] {
  const scores = new Map<string, number>();
  for (const list of [a, b]) list.forEach((name, i) => scores.set(name, (scores.get(name) ?? 0) + 1 / (k + i + 1)));
  return [...scores.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([name]) => name);
}

export interface CodeResult {
  id: string;
  expect: string;
  meaning: string | null;
  words: string | null;
  hybrid: string | null;
}

/** For each code question: the top product by meaning, by words, and by both merged. */
export async function compareProductSearch(questions: readonly CodeQuestion[], products: readonly CatalogProduct[], embedder: Embedder): Promise<CodeResult[]> {
  const productVectors = await embedder.embed(products.map((p) => productText(p.name, p.description)));
  const queryVectors = await embedder.embed(questions.map((q) => q.query));
  return questions.map((q, i) => {
    const meaning = products
      .map((p, j) => ({ name: p.name, s: cosineSimilarity(queryVectors[i]!, productVectors[j]!) }))
      .sort((a, b) => b.s - a.s)
      .map((p) => p.name);
    const words = rankByWords(q.query, products);
    return { id: q.id, expect: q.expect, meaning: meaning[0] ?? null, words: words[0] ?? null, hybrid: mergeRankings(meaning, words)[0] ?? null };
  });
}
