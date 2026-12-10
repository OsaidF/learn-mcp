-- 0008: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Each company's sales policies, split into passages (one numbered rule per
-- row) with an embedding of each: 1,024 numbers from bge-m3 on Workers AI,
-- placed so that rules with similar meaning get similar numbers. A search
-- embeds the question with the same model and returns the passages nearest
-- to it by cosine distance (<=>), each with its document and line to cite.
--
-- Passages live here, in the company's own database, under the same forced
-- row-level security as every other business row: no separate vector
-- database, no second copy of anyone's data, no second place to get
-- tenancy right. Like every migration, this runs on every tenant database
-- (npm run db:migrate:all): the shared one and each enterprise company's own.

-- pgvector: the vector type, the distance operators and the vector indexes.
-- Installed per database (Neon offers it on every plan); the owner running
-- this migration installs it, and the connector only uses its type and
-- operators, which need no extra grant.
create extension if not exists vector;

-- One row per policy document a company has loaded. Only documents the
-- company says count are ever loaded (the loader enforces that list), so a
-- stale or unofficial document never reaches a search (lesson 19.15).
create table public.policy_documents (
  org_id      text        not null check (btrim(org_id) <> ''),
  -- A short, stable name such as 'discounts': what a citation names.
  document_id text        not null check (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        not null check (btrim(title) <> '' and length(title) <= 200),
  -- Where the document came from, e.g. policies/osaid/discounts.md, so a
  -- person can open it and check the cited line.
  file        text        not null check (btrim(file) <> '' and length(file) <= 300),
  updated_at  timestamptz not null default now(),
  -- Who loaded this version: a user ID from the verified token, or the name
  -- of the loader script.
  updated_by  text        not null check (btrim(updated_by) <> ''),
  primary key (org_id, document_id)
);

-- One row per passage: one rule, with the line it sits on in its file.
--
-- The company and the embedding are on the SAME row, on purpose. With the
-- embeddings in a table of their own, joined to the passages for the company
-- afterwards, an approximate index picks its nearest candidates from every
-- company first and the join then throws most of them away, so a search can
-- quietly return fewer passages than asked (lesson 19.13). Here the database
-- can narrow to the company first, through the key.
create table public.policy_passages (
  org_id          text         not null check (btrim(org_id) <> ''),
  document_id     text         not null,
  -- The line in the source file, counting the title and blank lines, so a
  -- citation such as "Discounts, line 5" points at the rule itself.
  line            integer      not null check (line >= 1),
  content         text         not null check (btrim(content) <> '' and length(content) <= 1000),
  -- SHA-256 of content: shows when a rule's text changed after it was
  -- embedded, which leaves its embedding stale.
  content_sha256  text         not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  -- bge-m3 makes 1,024 numbers; the column refuses any other length.
  embedding       vector(1024) not null,
  -- Which model made the embedding. Two models' numbers can't be compared, so
  -- a search reads only rows made by the model it embeds the question with.
  embedding_model text         not null check (btrim(embedding_model) <> ''),
  primary key (org_id, document_id, line),
  -- Replacing a document is one DELETE of the document and one INSERT of the
  -- new version: its old passages go with it.
  foreign key (org_id, document_id) references public.policy_documents (org_id, document_id) on delete cascade
);

-- Products found by meaning ("something for keeping drinks cold"): a
-- description and its embedding, on the product's own row, for the same
-- reason as above. All nullable: products added before this step have none
-- until the loader writes them, and find_products skips those.
alter table public.products
  add column description                 text check (description is null or (btrim(description) <> '' and length(description) <= 1000)),
  add column description_sha256          text check (description_sha256 is null or description_sha256 ~ '^[0-9a-f]{64}$'),
  add column description_embedding       vector(1024),
  add column description_embedding_model text check (description_embedding_model is null or btrim(description_embedding_model) <> ''),
  -- An embedding always says which model made it, and is never left without
  -- the description it was made from.
  add constraint products_description_embedding_complete check (
    (description_embedding is null and description_embedding_model is null) or
    (description_embedding is not null and description_embedding_model is not null and description is not null)
  );

-- No vector index yet. With a dozen passages per company the database reads
-- that company's rows through the primary key and measures each one exactly,
-- which is both correct and fast; EXPLAIN shows it. An HNSW index comes in a
-- later migration, once we have looked at the plan.

-- Same guard as every business table (migrations 0006 and 0007): the
-- connector sees and writes only the company set for the current
-- transaction, and fails closed when none is set.
alter table public.policy_documents enable row level security;
alter table public.policy_documents force  row level security;
create policy tenant_isolation on public.policy_documents for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.policy_passages  enable row level security;
alter table public.policy_passages  force  row level security;
create policy tenant_isolation on public.policy_passages for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- products already has its policy (0006), and the connector already may
-- update it (0005), which covers writing descriptions and embeddings.

-- Read, add and remove documents and passages. Not UPDATE: a document is
-- replaced as a whole, never edited in place, so a passage and its embedding
-- always come from the same version. Not TRUNCATE, which row-level security
-- doesn't filter.
grant select, insert, delete on public.policy_documents, public.policy_passages to stockroom_app;
revoke truncate on public.policy_documents, public.policy_passages from public, stockroom_app, current_user;
