-- 0011: HNSW indexes for the two searches by meaning (README prompt 8).
--
-- HNSW is a graph index for approximate nearest-neighbour search: it finds
-- the closest vectors without comparing the question with every row.
-- vector_cosine_ops matches the `<=>` cosine distance src/policies.ts orders by.
--
-- Today Postgres does not use these indexes, and is right not to: every search
-- filters on the company first, and a company has a few dozen passages and
-- products, which it compares exactly in about 2 ms. Measured on 10,000
-- random vectors (db/vector-index-scale.sql): 200 rows for one company take
-- 1.6 to 2.7 ms without the index; 10,000 rows for ONE company take 59 ms
-- without it and 5 ms with it. So the index starts to matter once a single
-- company has a few thousand vectors, and it is cheap to have before then.
--
-- The cost: the index is approximate (it can miss a close row; it found 6 of
-- the exact top 10 on random vectors, the hardest case, and does far better
-- on real embeddings, which cluster), and it is larger than the vectors
-- themselves (78 MB for those 10,000 vectors, beside 54 MB of table).
--
-- Row-level security and the company filter apply AFTER the index, so
-- src/policies.ts turns on hnsw.iterative_scan in the search transaction:
-- the index then keeps searching until it has enough of THIS company's rows.
--
-- Plain CREATE INDEX (not CONCURRENTLY, which cannot run inside the
-- migration's transaction): the tables are small, so the brief lock is fine.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
