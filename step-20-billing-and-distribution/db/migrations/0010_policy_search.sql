-- 0010_policy_search
--
-- SEARCH BY MEANING (book lessons 19.13 to 19.15) with pgvector, inside the
-- same database, the same tables' rules and the same row-level security as
-- every other company row. No separate vector database, so no second copy of
-- any company's data and no second place to enforce tenancy.
--
--   policy_documents  one row per company document (discounts.md, returns.md...)
--   policy_passages   one row per RULE of a document: its line number (the
--                     citation), its text and its embedding, a vector(1024)
--                     from bge-m3 on Workers AI.
--   products          gains a plain-sentence description and its embedding,
--                     for find_products.
--
-- THE COMPANY IN EVERY KEY: passages point at their document with
-- (org_id, document_id), so a passage of company A can never hang off a
-- document of company B.
--
-- THE MODEL IN EVERY ROW: an embedding only means something next to another
-- embedding from the SAME model. Each vector records which model made it, and
-- the search only compares vectors made by the model it embedded the question
-- with. A test vector can never be ranked against a bge-m3 vector.
--
-- Like 0008 and 0009 this runs on every tenant database (npm run
-- db:migrate:all), so a dedicated company's passages live in its own database.

-- pgvector. On Neon the owner role may create it; IF NOT EXISTS because the
-- extension belongs to the database and a rerun must not fail.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A file-like name the citation shows, e.g. discounts.md.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,58}\.md$'),
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- Goes up by one each time an admin replaces the document.
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who loaded it, or "embed-script" (D1; no FK).
  updated_by  text        NOT NULL CHECK (updated_by <> ''),
  PRIMARY KEY (org_id, document_id)
);

COMMENT ON TABLE public.policy_documents IS 'Each company''s policy documents (discounts, returns, credit terms). Their rules are in policy_passages.';

CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL CHECK (org_id <> ''),
  document_id     text         NOT NULL,
  -- The rule's line number in the document as written: the citation.
  line            integer      NOT NULL CHECK (line BETWEEN 1 AND 10000),
  content         text         NOT NULL CHECK (length(content) BETWEEN 1 AND 500),
  -- The column type must match the model: bge-m3 gives 1,024 numbers, and an
  -- insert with any other length fails here.
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document deletes its old passages; no passage outlives its document.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.policy_passages IS 'One rule of a policy document per row, with its line number (the citation) and its embedding.';

-- No vector index yet: a company has tens of passages, and an exact scan of
-- them is faster than any index (step 8, prompt 8, shows it with EXPLAIN).
-- The primary key already starts with org_id, which is how every search filters.

ALTER TABLE public.products
  ADD COLUMN description text CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_embedding_model text,
  -- A vector without its model, or a model without its vector, is a bug.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

COMMENT ON COLUMN public.products.description IS 'One plain sentence about the product, searched by meaning by find_products.';

-- One plain sentence per sample product, for every company that has it (the
-- demo company, and any company the seed already copied it into). Migrations
-- run as the owner role, which on Neon bypasses row-level security (see 0007),
-- so this reaches every company's copy. npm run embed makes the embeddings.
UPDATE public.products p
   SET description = d.description
  FROM (VALUES
    ('Basmati Rice 5kg',        'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday cooking.'),
    ('Cooking Oil 3L',          'Refined vegetable cooking oil in a 3 litre bottle, for frying and everyday cooking.'),
    ('Sugar 1kg',               'White refined sugar in a 1 kg pack, for tea, baking and desserts.'),
    ('Red Lentils 1kg',         'Split red lentils (masoor daal) in a 1 kg pack, quick to cook for daal and soups.'),
    ('Black Tea 950g',          'Strong black tea leaves in a 950 g pack, for doodh patti and everyday chai.'),
    ('Mango Juice 1L',          'Mango fruit drink in a 1 litre carton, best served chilled.'),
    ('Mineral Water 1.5L x6',   'Six 1.5 litre bottles of still mineral drinking water.'),
    ('Full Cream Milk 1L',      'Full cream UHT milk in a 1 litre pack; keep refrigerated after opening.'),
    ('Plain Yogurt 500g',       'Fresh plain yogurt (dahi) in a 500 g tub; a chilled product that must stay in the fridge.'),
    ('Potato Chips 150g',       'Salted crispy potato chips in a 150 g bag, a snack for sharing.'),
    ('Chocolate Biscuits 12pk', 'Chocolate cream biscuits, a pack of 12 snack packs for lunch boxes and tea time.'),
    ('Laundry Detergent 2kg',   'Washing powder for clothes in a 2 kg box, for machine and hand washing.'),
    ('Dishwashing Liquid 1L',   'Lemon dishwashing liquid in a 1 litre bottle that cuts grease on plates and pans.'),
    ('Saffron 1g',              'Pure saffron threads in a 1 g pack, a premium spice for biryani, kheer and desserts.')
  ) AS d (name, description)
 WHERE p.name = d.name;

-- ROW-LEVEL SECURITY, exactly as 0007: enabled, FORCED (the owner too), one
-- policy for every role with the company check in USING and WITH CHECK, so a
-- transaction that set no company sees no passages and may write none.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING      (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
    -- TRUNCATE ignores row-level security, so nobody gets it (as in 0007).
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER', t);
  END LOOP;
END $$;

-- What the server's tools need, and no more:
--   search_sales_policy reads both tables;
--   add_policy_document creates or bumps a document (INSERT, UPDATE) and
--   replaces its passages (DELETE the old ones, INSERT the new ones).
-- No DELETE on documents: no tool removes one. The connector already reads
-- products (0005), which covers the new columns; only npm run embed, as the
-- owner, writes product embeddings.
GRANT SELECT, INSERT, UPDATE ON public.policy_documents TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON public.policy_passages TO stockroom_app;
