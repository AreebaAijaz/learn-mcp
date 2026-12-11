// The SQL behind search_sales_policy, find_products and add_policy_document.
// Every function takes the transaction forTenant() opened (src/db.ts), with
// the company from the verified token set for row-level security, and ALSO
// filters on that company itself: one guard in the query, one in Postgres.
// npm run embed and the tests reuse replacePolicyDocument(), so documents are
// stored one way only. No Worker-only imports (`import type` is erased).
import type { Db } from "./db";
import type { PolicyRule } from "./retrieval.ts";
import { toPgVector } from "./embedding.ts";

export interface PolicyPassage {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

/**
 * Tells pgvector to keep searching an HNSW index (migration 0011) until it has
 * enough rows that pass the WHERE clause and row-level security. Without it,
 * the index hands back about 40 nearest rows from EVERY company and the filter
 * then drops the others' rows, so a company could get fewer results than it
 * has, and the tool would abstain wrongly. `true` = for this transaction only,
 * like the company itself (src/db.ts). Postgres ignores it when it reads the
 * company's rows directly, which it does while a company has few vectors.
 */
async function searchAllMatches(db: Db): Promise<void> {
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
}

/**
 * The company's passages nearest to the question's vector, nearest first.
 * `<=>` is pgvector's cosine distance (0 = same direction), so similarity is
 * 1 - distance. Only vectors from the question's own model are compared.
 * The inner query orders by the distance ALONE, the only order an HNSW index
 * can serve; the outer one breaks ties by document and line, so the answer is
 * the same on every run.
 */
export async function nearestPassages(db: Db, orgId: string, question: number[], model: string, k: number): Promise<PolicyPassage[]> {
  await searchAllMatches(db);
  return db.query<PolicyPassage>(
    `SELECT n.document_id AS document, d.title, n.line, n.content, n.similarity
       FROM (SELECT p.org_id, p.document_id, p.line, p.content,
                    1 - (p.embedding <=> $1::vector) AS similarity
               FROM public.policy_passages p
              WHERE p.org_id = $2 AND p.embedding_model = $3
              ORDER BY p.embedding <=> $1::vector
              LIMIT $4) n
       JOIN public.policy_documents d ON d.org_id = n.org_id AND d.document_id = n.document_id
      ORDER BY n.similarity DESC, n.document_id, n.line`,
    [toPgVector(question), orgId, model, k],
  );
}

/** How many passages the company has for this model: 0 means "no documents loaded yet". */
export async function countPassages(db: Db, orgId: string, model: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM public.policy_passages WHERE org_id = $1 AND embedding_model = $2",
    [orgId, model],
  );
  return rows[0]?.n ?? 0;
}

export interface ProductMatch {
  product: string;
  category: string;
  list_price: string;
  description: string;
  similarity: number;
}

/** The company's products whose descriptions are nearest the query's vector (same shape as nearestPassages). */
export async function nearestProducts(db: Db, orgId: string, query: number[], model: string, k: number): Promise<ProductMatch[]> {
  await searchAllMatches(db);
  return db.query<ProductMatch>(
    `SELECT n.name AS product, c.name AS category, n.list_price::text AS list_price, n.description, n.similarity
       FROM (SELECT p.org_id, p.category_id, p.name, p.list_price, p.description,
                    1 - (p.description_embedding <=> $1::vector) AS similarity
               FROM public.products p
              WHERE p.org_id = $2 AND p.description_embedding_model = $3
              ORDER BY p.description_embedding <=> $1::vector
              LIMIT $4) n
       JOIN public.categories c ON c.org_id = n.org_id AND c.category_id = n.category_id
      ORDER BY n.similarity DESC, n.name`,
    [toPgVector(query), orgId, model, k],
  );
}

/** How many of the company's products can be searched with this model. */
export async function countSearchableProducts(db: Db, orgId: string, model: string): Promise<number> {
  const rows = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM public.products WHERE org_id = $1 AND description_embedding_model = $2",
    [orgId, model],
  );
  return rows[0]?.n ?? 0;
}

export interface StoredDocument {
  document_id: string;
  title: string;
  version: number;
  passages: number;
  /** True if an earlier version of the document was replaced. */
  replaced: boolean;
}

/**
 * Stores a document and its passages, REPLACING any earlier version of the
 * same document for this company: the document row is created or its version
 * bumped, its old passages are deleted, and the new ones inserted. The caller
 * runs this inside one transaction, so a failure part-way leaves the previous
 * version exactly as it was, and no search ever sees half a document.
 */
export async function replacePolicyDocument(
  db: Db,
  orgId: string,
  doc: { documentId: string; title: string; rules: readonly PolicyRule[] },
  vectors: readonly number[][],
  model: string,
  updatedBy: string,
): Promise<StoredDocument> {
  if (vectors.length !== doc.rules.length) throw new Error("One vector per rule is required.");
  const [row] = await db.query<{ version: number; replaced: boolean }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE
        SET title = EXCLUDED.title, version = policy_documents.version + 1,
            updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING version, version > 1 AS replaced`,
    [orgId, doc.documentId, doc.title, updatedBy],
  );
  await db.query("DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  // One INSERT for every rule: three parallel arrays, unnested into rows.
  await db.query(
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, r.line, r.content, r.embedding::vector, $6
       FROM unnest($3::int[], $4::text[], $5::text[]) AS r (line, content, embedding)`,
    [orgId, doc.documentId, doc.rules.map((r) => r.line), doc.rules.map((r) => r.content), vectors.map(toPgVector), model],
  );
  return { document_id: doc.documentId, title: doc.title, version: row!.version, passages: doc.rules.length, replaced: row!.replaced };
}

/**
 * Step 16: the current version of one of the company's documents, or null if
 * it doesn't exist yet. add_policy_document asks the admin to confirm only
 * when it would REPLACE a document, and binds that confirmation to this version.
 */
export async function documentVersion(db: Db, orgId: string, documentId: string): Promise<number | null> {
  const rows = await db.query("SELECT version FROM public.policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  const version = rows[0]?.version;
  return typeof version === "number" ? version : null;
}
