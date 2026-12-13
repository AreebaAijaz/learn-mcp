// What `npm run embed` does, without Node-only imports, so the tests run the
// same code against the test database (with the test embedder).
//
// It runs as the OWNER role inside the caller's transaction, with the company
// set for row-level security, exactly like the seed (scripts/seed-core.ts).
import type { Db } from "../src/db";
import type { Embedder } from "../src/embedding.ts";
import { toPgVector } from "../src/embedding.ts";
import { replacePolicyDocument, type StoredDocument } from "../src/policies.ts";
import { passageText, productText, splitDocument } from "../src/retrieval.ts";

export interface PolicyFile {
  /** The file name, used as the document ID and the citation: discounts.md. */
  documentId: string;
  text: string;
}

/** Who loaded a document, when it wasn't an admin through the tool. */
export const EMBED_SCRIPT_USER = "embed-script";

/** Better Auth organization IDs: letters, digits, '-' and '_'. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Sets the company for the rest of the caller's transaction and checks it stuck. */
export async function setTenantFor(db: Db, orgId: string): Promise<void> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID. Use the orgId the whoami tool shows.`);
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const rows = await db.query<{ tenant: string | null }>("SELECT current_setting('app.tenant_id', true) AS tenant");
  if (rows[0]?.tenant !== orgId) throw new Error("embed must run inside a transaction (BEGIN ... COMMIT), so the company setting lasts.");
}

/**
 * Splits each file into one passage per rule, embeds every passage, and
 * stores each document for the company, replacing any earlier version.
 * Splitting happens before any embedding, so a bad file costs no model calls.
 */
export async function loadPolicies(db: Db, orgId: string, files: readonly PolicyFile[], embedder: Embedder): Promise<StoredDocument[]> {
  await setTenantFor(db, orgId);
  const docs = files.map((f) => ({ documentId: f.documentId, ...splitDocument(f.documentId, f.text) }));
  const stored: StoredDocument[] = [];
  for (const doc of docs) {
    const vectors = await embedder.embed(doc.rules.map((r) => passageText(doc.title, r.content)));
    stored.push(await replacePolicyDocument(db, orgId, doc, vectors, embedder.model, EMBED_SCRIPT_USER));
  }
  return stored;
}

/**
 * Embeds the company's product descriptions (name and description together)
 * and stores each vector with its model. Products without a description are
 * left unsearchable. Returns how many products were embedded.
 */
export async function embedProducts(db: Db, orgId: string, embedder: Embedder): Promise<number> {
  await setTenantFor(db, orgId);
  const products = await db.query<{ product_id: string; name: string; description: string }>(
    `SELECT product_id::text, name, description FROM public.products
      WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id`,
    [orgId],
  );
  if (products.length === 0) return 0;
  const vectors = await embedder.embed(products.map((p) => productText(p.name, p.description)));
  await db.query(
    `UPDATE public.products p
        SET description_embedding = v.embedding::vector, description_embedding_model = $2
       FROM unnest($3::bigint[], $4::text[]) AS v (product_id, embedding)
      WHERE p.org_id = $1 AND p.product_id = v.product_id`,
    [orgId, embedder.model, products.map((p) => p.product_id), vectors.map(toPgVector)],
  );
  return products.length;
}
