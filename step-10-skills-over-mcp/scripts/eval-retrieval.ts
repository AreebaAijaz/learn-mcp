// npm run eval:retrieval                          the measured run: bge-m3 on Workers AI
// npm run eval:retrieval -- --embedder test       offline, no token (what CI runs)
// npm run eval:retrieval -- --check               fail if a number drops below evals/baseline.json
// npm run eval:retrieval -- --update-baseline     record this run as the new baseline
//
// Runs evals/retrieval.json (book lesson 19.16): for each question, does the
// expected rule come back in the top three, and does the search abstain on the
// questions the policies don't answer? It also prints the similarities, so
// you can choose the threshold (src/retrieval.ts), and compares search by
// words with search by meaning on evals/product-codes.json.
//
// The real model needs WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in the
// git-ignored .env.workers-ai. No database is used: see scripts/eval-core.ts.
import { readFile, writeFile } from "node:fs/promises";
import { testEmbedder, type Embedder } from "../src/embedding.ts";
import { POLICY_THRESHOLDS } from "../src/retrieval.ts";
import type { PolicyFile } from "./embed-core.ts";
import { compareProductSearch, retrieveInMemory, score, thresholdWindow, type CatalogProduct, type CodeQuestion, type EvalSet } from "./eval-core.ts";
import { readPolicySet, type PolicySet } from "./policy-files.ts";
import { restEmbedder } from "./workers-ai.ts";

const BASELINE_FILE = "evals/baseline.json";
const has = (flag: string) => process.argv.includes(flag);
const embedderArg = process.argv[process.argv.indexOf("--embedder") + 1];

let embedder: Embedder;
try {
  embedder = has("--embedder") && embedderArg === "test" ? testEmbedder : restEmbedder();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const set = JSON.parse(await readFile("evals/retrieval.json", "utf8")) as EvalSet;
const files = new Map<string, PolicyFile[]>();
for (const company of Object.keys(set.companies)) files.set(company, await readPolicySet(company as PolicySet));

const threshold = POLICY_THRESHOLDS[embedder.model];
const s = score(set.questions, await retrieveInMemory(set, files, embedder, threshold));

console.log(`Model: ${embedder.model}   Threshold: ${threshold}\n`);
console.log("id   ok   expected              got (top three above the threshold)        best   expected's similarity");
for (const r of s.results) {
  console.log(
    `${r.id.padEnd(4)} ${r.ok ? "yes " : "NO  "} ${r.expect.padEnd(21)} ${r.got.slice(0, 42).padEnd(42)} ${String(r.best ?? "-").padEnd(6)} ${r.expectedSimilarity ?? "-"}`,
  );
}
const found = s.foundInTop3 / s.answerable;
const abstention = s.abstainedCorrectly / s.shouldAbstain;
console.log(`\nFound in the top three: ${s.foundInTop3}/${s.answerable} (${(found * 100).toFixed(0)}%)`);
console.log(`Correct abstentions:    ${s.abstainedCorrectly}/${s.shouldAbstain} (${(abstention * 100).toFixed(0)}%)`);
const w = thresholdWindow(s);
console.log(
  w.low !== null && w.high !== null && w.low < w.high
    ? `A threshold above ${w.low} and at or below ${w.high} gets every question right with this model.`
    : `No single threshold separates every question (off-topic best ${w.low}, weakest expected rule ${w.high}): look at the rows marked NO.`,
);

// --- Search by words beside search by meaning, on product codes -------------------
// The product descriptions come from the migration that writes them, so there
// is one source for them.
const migration = await readFile("db/migrations/0010_policy_search.sql", "utf8");
const products: CatalogProduct[] = [...migration.matchAll(/^\s*\('([^']+)',\s*'([^']+)'\),?\s*$/gm)].map((m) => ({ name: m[1]!, description: m[2]! }));
const codes = (JSON.parse(await readFile("evals/product-codes.json", "utf8")) as { questions: CodeQuestion[] }).questions;
const compared = await compareProductSearch(codes, products, embedder);
const hits = (k: "meaning" | "words" | "hybrid") => compared.filter((c) => c[k] === c.expect).length;
console.log(`\nProduct codes (${products.length} products), top result right:`);
for (const c of compared) console.log(`  ${c.id} expect ${c.expect}: meaning ${c.meaning}, words ${c.words}, both ${c.hybrid}`);
console.log(`  meaning ${hits("meaning")}/${codes.length}, words ${hits("words")}/${codes.length}, both merged ${hits("hybrid")}/${codes.length}`);
console.log("  Add hybrid search to find_products only if 'both merged' beats 'meaning' with bge-m3.");

// --- The baseline -----------------------------------------------------------------
type Baseline = Record<string, { found_in_top3: number; abstention: number; threshold: number }>;
const baseline = JSON.parse(await readFile(BASELINE_FILE, "utf8").catch(() => "{}")) as Baseline;
const now = { found_in_top3: Number(found.toFixed(3)), abstention: Number(abstention.toFixed(3)), threshold };

if (has("--update-baseline")) {
  baseline[embedder.model] = now;
  await writeFile(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`\nRecorded this run as the ${embedder.model} baseline in ${BASELINE_FILE}.`);
}

if (has("--check")) {
  const base = baseline[embedder.model];
  if (!base) {
    console.error(`\nNo ${embedder.model} baseline in ${BASELINE_FILE}. Record one with --update-baseline.`);
    process.exit(1);
  }
  const drops = (["found_in_top3", "abstention"] as const).filter((k) => now[k] < base[k]);
  if (drops.length > 0) {
    for (const k of drops) console.error(`\nFAIL: ${k} dropped from ${base[k]} to ${now[k]}.`);
    process.exit(1);
  }
  console.log(`\nOK: no drop against the ${embedder.model} baseline (found ${base.found_in_top3}, abstention ${base.abstention}).`);
}
