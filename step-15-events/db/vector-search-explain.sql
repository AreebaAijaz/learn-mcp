-- npm run db:sql -- db/vector-search-explain.sql
--
-- How Postgres runs the two searches by meaning (src/policies.ts), before and
-- after migration 0011 adds the HNSW indexes. The query vector is an existing
-- passage's own embedding, so the file needs no Workers AI call. Run as the
-- owner from .env, which skips row-level security, so the company is in the
-- WHERE clause exactly as the tools write it.

-- How many vectors there are to search
SELECT (SELECT count(*) FROM policy_passages) AS passages,
       (SELECT count(*) FROM products WHERE description_embedding IS NOT NULL) AS products_with_vectors;

-- Indexes on the vector columns (none before 0011)
SELECT tablename, indexname FROM pg_indexes
WHERE tablename IN ('policy_passages', 'products') AND indexdef ILIKE '%hnsw%';

-- The passage search as the planner chooses it
EXPLAIN ANALYZE
SELECT document_id, line, 1 - (embedding <=> (SELECT embedding FROM policy_passages LIMIT 1)) AS similarity
FROM policy_passages
WHERE org_id = (SELECT org_id FROM policy_passages LIMIT 1)
  AND embedding_model = '@cf/baai/bge-m3'
ORDER BY embedding <=> (SELECT embedding FROM policy_passages LIMIT 1)
LIMIT 3;

-- The same search with sequential scans discouraged, to show the index CAN be
-- used; at a few dozen rows the planner rightly prefers reading the table
BEGIN;
SET LOCAL enable_seqscan = off;
EXPLAIN ANALYZE
SELECT document_id, line, 1 - (embedding <=> (SELECT embedding FROM policy_passages LIMIT 1)) AS similarity
FROM policy_passages
WHERE org_id = (SELECT org_id FROM policy_passages LIMIT 1)
  AND embedding_model = '@cf/baai/bge-m3'
ORDER BY embedding <=> (SELECT embedding FROM policy_passages LIMIT 1)
LIMIT 3;
ROLLBACK;

-- Space used by each table and its indexes
SELECT relname AS table_name,
       pg_size_pretty(pg_table_size(oid)) AS table_size,
       pg_size_pretty(pg_indexes_size(oid)) AS index_size
FROM pg_class WHERE relname IN ('policy_passages', 'products');
