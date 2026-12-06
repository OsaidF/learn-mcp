-- Step 8: HNSW indexes for search by meaning (book lesson 19.14, field guide F4).
--
-- At this size they change nothing: EXPLAIN (npm run explain:search) shows
-- each search reads the company's few dozen rows and measures every one
-- exactly, because that is cheaper than walking a graph. The planner starts
-- to choose an index once a company has many thousands of passages, and an
-- exact scan of a whole company's rows starts to cost real time. They are
-- added now so that growth needs no migration, and so the question set
-- (npm run eval:retrieval) checks that the results are still right when the
-- index IS used: HNSW is approximate, and can miss a nearest row an exact
-- scan would find.
--
-- vector_cosine_ops matches the <=> operator the searches order by; an index
-- built for another distance would never be used. The defaults (m = 16,
-- ef_construction = 64, and hnsw.ef_search = 40 at query time) are pgvector's
-- and are fine until the question set says otherwise.
--
-- The company filter runs AFTER the index finds its nearest rows. With many
-- companies in one table, set hnsw.iterative_scan = relaxed_order for the
-- search transaction, so the index keeps looking until enough of the
-- company's own rows are found (pgvector 0.8). Row-level security still
-- decides which rows come back: an index never bypasses a policy.
create index if not exists policy_passages_embedding
  on public.policy_passages using hnsw (embedding vector_cosine_ops);

-- Products without a description have no embedding, and the index skips them.
create index if not exists products_description_embedding
  on public.products using hnsw (description_embedding vector_cosine_ops);
