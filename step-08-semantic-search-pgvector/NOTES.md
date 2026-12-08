Live MCP URL: https://learn-mcp-step-08.muhammadaijaz3333.workers.dev/mcp

Deployed 2026-12-08 with a new `BETTER_AUTH_SECRET` (generated and piped straight to `wrangler secret put`, never printed). A POST to `/mcp` without a token returns 401, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, and that metadata URL returns 200. Neon: shared and enterprise databases both at migration 0011.

# Step 08 notes

In this step I added pgvector on Neon to my MCP server, so it can search company policies and products by meaning.

## How to run

```
npm install
npm test
npm run eval:retrieval
npm run deploy
```

## Retrieval results

`npm run eval:retrieval` runs `evals/retrieval.json`: 12 questions, 6 per company (5 answerable, 1 off-topic).

| Run | Model | Threshold | Found in the top three | Correct abstentions |
| --- | --- | --- | --- | --- |
| CI baseline | `test-hash-v1` (test embedder) | 0.2 | 9/10 (90%) | 2/2 (100%) |
| Measured (2026-12-08) | `@cf/baai/bge-m3` | 0.5 | 10/10 (100%) | 2/2 (100%) |

- The test embedder misses k3 ("send back yogurt that went off"): it shares almost no words with the rule ("Chilled goods such as milk and yogurt..."). bge-m3 finds it first, at similarity 0.719: the paraphrase that search by meaning exists for.
- bge-m3 similarities of the expected passage: 0.596 to 0.772 for the 10 answerable questions. Best match for the two off-topic questions: 0.348 (k6) and 0.428 (r6).
- **Threshold for bge-m3: 0.5.** The eval says any threshold above 0.428 and at or below 0.596 gets all 12 right. 0.5 sits near the middle of that window: 0.07 above the closest off-topic question and 0.10 below the weakest right answer (r2, "biggest discount on a small order"). So a slightly odder off-topic question still abstains, and a slightly vaguer real one still gets cited. Recorded in `evals/baseline.json`. The window is only 0.17 wide, measured on 12 questions, so I will widen the question set before trusting it with a client's real documents.

## Search by words beside search by meaning

`evals/product-codes.json` has three size-code questions (950g, 1.5L x6, 12pk).

- Test embedder: meaning 3/3, words 3/3, both merged 3/3.
- bge-m3: meaning 3/3, words 3/3, both merged 3/3.
- Decision: **no hybrid search.** With bge-m3, meaning alone already finds every size code, so merging in a word search would add code and a second ranking for no measured gain. Revisit when a question set shows meaning missing codes.

## Indexes and cost (prompt 8)

**EXPLAIN.** `npm run db:sql -- db/vector-search-explain.sql` shows the passage search. The dev branch has no passages until `npm run embed` runs, and at a few dozen rows per company Postgres reads the company's rows through the primary key (which starts with `org_id`) and sorts them: under 0.1 ms. That is the right plan at this size.

**When an index matters.** `npm run db:sql -- db/vector-index-scale.sql` builds a temporary table of 10,000 random 1,024-number vectors for 50 companies:

| Search | Rows compared | Time |
| --- | --- | --- |
| One company, 200 rows, no index | 200 | 1.6 to 2.7 ms |
| One company, 10,000 rows, no index | 10,000 | 59 ms |
| One company, 10,000 rows, HNSW index | about 40 | 5 ms |

The company filter keeps searches small, so the index starts to matter only once a single company has a few thousand vectors. Migration `0011_vector_indexes.sql` adds HNSW indexes (`vector_cosine_ops`) on `policy_passages.embedding` and `products.description_embedding` now, while they are cheap to build. It is applied to both databases (shared and enterprise, both at 0011). Two changes go with it in `src/policies.ts`:
- The searches order by the distance alone inside a subquery, then break ties outside it. An HNSW index can only serve `ORDER BY distance`, so the old `ORDER BY distance, document_id, line` could never use it.
- Each search sets `hnsw.iterative_scan = strict_order` for its transaction. Row-level security and the company filter apply after the index, which hands back about 40 nearest rows from every company. Without iterative scan, a big company beside bigger ones could get fewer results than it has, and the tool would abstain wrongly.

The trade-off: HNSW is approximate. On random vectors, the hardest case, it found 6 of the exact top 10; real embeddings cluster and do much better. It is also larger than the data: 78 MB of index beside 54 MB of table for 10,000 vectors.

**Storage.** About 13 KB per passage with its index (5.4 KB of row, mostly the 4 KB vector, plus 7.8 KB of index), so 1,000 passages take about 13 MB. Neon's free plan has 0.5 GB per project: roughly 35,000 passages across all companies, before other data.

**Embedding cost** (Workers AI pricing page, checked 2026-12-08): bge-m3 costs $0.012 per million input tokens (1,075 neurons per million), and every account gets 10,000 free neurons a day.
- A passage is "title: rule", about 40 tokens, so 1,000 passages are about 40,000 tokens: 43 neurons, about $0.0005. Re-embedding every passage of every company stays inside the free allowance until roughly 230,000 passages a day.
- A question is about 15 tokens, so the free allowance covers about 600,000 searches a day. Embedding is not where this costs money; storage and Postgres compute are.

## Project defence

https://youtu.be/plcVkMNsbb8

## Reflection

- What I learned: Each company's data is kept separately, so one company only gets its own data.
- What was hard and how I got past it: Nothing was really hard for me in this step.
- What I will learn next on my own: Step 9, showing UI inside the chat with MCP Apps.
