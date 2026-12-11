-- npm run db:sql -- db/vector-index-scale.sql
--
-- When does an HNSW index start to matter? This builds a TEMPORARY table of
-- 10,000 random 1,024-number vectors spread over 50 companies (Postgres drops
-- it when the script's session ends, so nothing is left behind), then times
-- the same search shape as src/policies.ts without and with an index. Random
-- vectors are the hardest case for HNSW, so the recall here is a floor.
-- Takes about a minute.

SET maintenance_work_mem = '256MB';

-- 10,000 passages for 50 companies (200 each)
CREATE TEMPORARY TABLE scale_passages AS
SELECT i AS id, 'org_' || (i % 50) AS org_id,
       (SELECT array_agg(random()::real) FROM generate_series(1, 1024) WHERE i > 0)::vector(1024) AS embedding
FROM generate_series(1, 10000) AS i;

-- One query vector
CREATE TEMPORARY TABLE scale_query AS
SELECT (SELECT array_agg(random()::real) FROM generate_series(1, 1024))::vector(1024) AS v;

ANALYZE scale_passages;

-- Without an index: every row of the company is compared (exact)
EXPLAIN ANALYZE
SELECT id FROM scale_passages
WHERE org_id = 'org_7'
ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 3;

-- Without an index, across ALL 10,000 rows (one big company)
EXPLAIN ANALYZE
SELECT id FROM scale_passages
ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 3;

-- Build the index, as migration 0011 does
CREATE INDEX scale_passages_hnsw ON scale_passages USING hnsw (embedding vector_cosine_ops);

-- With the index, across all rows
EXPLAIN ANALYZE
SELECT id FROM scale_passages
ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 3;

-- With the index and a company filter, iterative scan OFF: the index hands
-- back about 40 nearest rows (hnsw.ef_search) from ALL companies, and the
-- filter keeps only this company's, so a search can return fewer than 3
SET hnsw.iterative_scan = off;
SELECT count(*) AS rows_returned_iterative_off FROM (
  SELECT id FROM scale_passages WHERE org_id = 'org_7'
  ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 3
) AS r;

-- The same with iterative scan ON (what src/policies.ts sets): the index
-- keeps searching until it has 3 of this company's rows
SET hnsw.iterative_scan = strict_order;
EXPLAIN ANALYZE
SELECT id FROM scale_passages WHERE org_id = 'org_7'
ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 3;

-- Recall: how many of the exact top 10 (no index) the index finds
SET enable_indexscan = off;
CREATE TEMPORARY TABLE exact_top AS
SELECT id FROM scale_passages ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 10;
SET enable_indexscan = on;
SELECT count(*) AS found_of_exact_top10 FROM exact_top
WHERE id IN (SELECT id FROM scale_passages ORDER BY embedding <=> (SELECT v FROM scale_query) LIMIT 10);

-- What 10,000 vectors cost in space
SELECT pg_size_pretty(pg_table_size('scale_passages')) AS table_size,
       pg_size_pretty(pg_relation_size('scale_passages_hnsw')) AS hnsw_index_size;
