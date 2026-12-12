// npm run embed -- --org <orgId> --policies karakoram
// npm run embed -- --org <orgId> --policies ravi --database enterprise
// npm run embed -- --org <orgId>                      (products only)
// npm run embed -- --org <orgId> --policies ravi --embedder test   (offline, no token)
//
// Loads one sample policy set (policies/<set>/*.md) into a company: one
// passage per rule, embedded with bge-m3 and stored under row-level security,
// replacing any earlier version of each document. It also embeds the
// company's product descriptions for find_products.
//
// Database: MIGRATION_DATABASE_URL from .env (the owner role), or with
// --database <name>, MIGRATION_DATABASE_URL_<NAME>: load a dedicated company
// into the database the tenant catalog sends it to, or the server won't see it.
// Workers AI: WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID from the
// git-ignored .env.workers-ai.
import { Client } from "pg";
import type { Db } from "../src/db";
import { testEmbedder, type Embedder } from "../src/embedding.ts";
import { embedProducts, loadPolicies } from "./embed-core.ts";
import { withVerifiedTls } from "./migration-files.ts";
import { POLICY_SETS, readPolicySet, type PolicySet } from "./policy-files.ts";
import { restEmbedder } from "./workers-ai.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const orgId = arg("--org") ?? fail("Usage: npm run embed -- --org <orgId> [--policies karakoram|ravi] [--database enterprise] [--embedder test]");
const set = arg("--policies");
if (set !== undefined && !(POLICY_SETS as readonly string[]).includes(set)) fail(`--policies must be one of: ${POLICY_SETS.join(", ")}.`);
const database = arg("--database");
if (database !== undefined && !/^[a-z0-9_]{1,40}$/.test(database)) fail("--database must be a name like enterprise (for MIGRATION_DATABASE_URL_ENTERPRISE).");
const urlVar = database ? `MIGRATION_DATABASE_URL_${database.toUpperCase()}` : "MIGRATION_DATABASE_URL";
const url = process.env[urlVar] ?? fail(`${urlVar} is not set. Copy .env.example to .env.`);

let embedder: Embedder;
try {
  embedder = arg("--embedder") === "test" ? testEmbedder : restEmbedder();
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

// Read and check the files before touching the database.
const files = set ? await readPolicySet(set as PolicySet) : [];

console.log(`Database: ${new URL(url).hostname}  Company: ${orgId}  Model: ${embedder!.model}`);
const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 20_000 });
client.on("error", (err) => console.error("postgres client error:", err.message));
await client.connect();
const db: Db = { query: async (text, params = []) => (await client.query(text, [...params])).rows };
try {
  // All or nothing: a failure part-way leaves the company exactly as it was.
  await client.query("BEGIN");
  const docs = await loadPolicies(db, orgId, files, embedder!);
  const products = await embedProducts(db, orgId, embedder!);
  await client.query("COMMIT");
  for (const d of docs) console.log(`  ${d.document_id}: ${d.passages} passages, version ${d.version}${d.replaced ? " (replaced the previous version)" : ""}`);
  console.log(`  products: ${products} embedded`);
  if (products === 0) console.log("  (No products with descriptions. Seed the company first: npm run db:seed -- --org <orgId>.)");
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await client.end();
}
