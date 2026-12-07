-- Custom migration: store SEO metadata. A store owner can set a meta title and a meta description for the storefront's
-- home page; the public storefront function returns both (null when not set, and the frontend falls back to the store name
-- and description).
--
--   * stores.meta_title (max 70 characters) and stores.meta_description (max 160 characters), both nullable. Existing rows
--     get NULL; nothing is backfilled. Columns and constraints are only added when missing, so the migration can run again
--     on a database that already has them (an existing constraint is checked, not replaced).
--   * The app role may update the two columns (column-level grant, like the other store settings). Row access is still
--     decided by the existing stores RLS policies, so only an admin of the owning organization can change them.
--   * get_public_storefront() is PATCHED IN PLACE, not redefined. This migration runs after the store-isolation migrations
--     (0082-0088), whose rewrite of the function (0085) added `p.store_id = v_store.id` to the product list; a copy of the
--     older definition (0027) would silently remove that filter. So the live definition is read with pg_get_functiondef and
--     exactly two edits are made to it: the two SEO columns join the store SELECT, and the two SEO keys join the returned
--     JSON. Everything else (every filter, the signature, the owner, the grants, SECURITY DEFINER, STABLE and the empty
--     search_path) is the live function's own, because CREATE OR REPLACE keeps the owner and the ACL.
--
--     The patch refuses to run, and rolls back, when:
--       - the function does not exist;
--       - the product filter `p.store_id = v_store.id` is missing (a function that lost its store isolation must be
--         repaired first, not extended);
--       - only part of the SEO change is there, or an edit's anchor text is missing or occurs more than once;
--       - the owner, ACL, SECURITY DEFINER, volatility or search_path differ after the replacement.
--     When both SEO columns and both SEO keys are already in the function it changes nothing.
--
-- Rolling it back by hand: DROP the two constraints and the two columns, then re-run the function statement of 0085 on the
-- previous text (or remove the two SEO lines from the live function the same way this migration added them).

ALTER TABLE public.stores ADD COLUMN IF NOT EXISTS meta_title text;
--> statement-breakpoint
ALTER TABLE public.stores ADD COLUMN IF NOT EXISTS meta_description text;
--> statement-breakpoint

-- A constraint of that name that already exists must still say what this migration means; otherwise stop instead of leaving a
-- different rule in place under the expected name.
DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def
  FROM pg_constraint c
  WHERE c.conrelid = 'public.stores'::regclass AND c.conname = 'stores_meta_title_check';
  IF NOT FOUND THEN
    ALTER TABLE public.stores ADD CONSTRAINT stores_meta_title_check
      CHECK (meta_title IS NULL OR char_length(meta_title) <= 70);
  ELSIF def NOT LIKE '%char_length(meta_title) <= 70%' THEN
    RAISE EXCEPTION 'stores_meta_title_check already exists with a different rule: %', def;
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO def
  FROM pg_constraint c
  WHERE c.conrelid = 'public.stores'::regclass AND c.conname = 'stores_meta_description_check';
  IF NOT FOUND THEN
    ALTER TABLE public.stores ADD CONSTRAINT stores_meta_description_check
      CHECK (meta_description IS NULL OR char_length(meta_description) <= 160);
  ELSIF def NOT LIKE '%char_length(meta_description) <= 160%' THEN
    RAISE EXCEPTION 'stores_meta_description_check already exists with a different rule: %', def;
  END IF;
END;
$$;
--> statement-breakpoint
GRANT UPDATE (meta_title, meta_description) ON public.stores TO authenticated;
--> statement-breakpoint

DO $$
DECLARE
  fn regprocedure := to_regprocedure('public.get_public_storefront(text)');
  def text;
  fixed text;
  b_secdef boolean;
  b_volatile "char";
  b_config text;
  b_owner oid;
  b_acl text;
  iso constant text := 'p.store_id = v_store.id';
  select_anchor constant text :=
    '(SELECT s\.id, s\.tenant_id, s\.name, s\.slug, s\.description, s\.logo_url, s\.currency)(\s+INTO v_store)';
  key_anchor constant text := '(''currency'', v_store\.currency,)';
  has_columns boolean;
  has_keys boolean;
  iso_before int;
  iso_after int;
  hits int;
BEGIN
  IF fn IS NULL THEN
    RAISE EXCEPTION 'get_public_storefront(text) does not exist; it cannot be patched with the SEO metadata';
  END IF;

  SELECT pg_get_functiondef(p.oid), p.prosecdef, p.provolatile, p.proconfig::text, p.proowner, p.proacl::text
  INTO def, b_secdef, b_volatile, b_config, b_owner, b_acl
  FROM pg_proc p WHERE p.oid = fn::oid;

  -- The store isolation of 0085 must be in the function we extend. Never extend a function that lost it.
  iso_before := (length(def) - length(replace(def, iso, ''))) / length(iso);
  IF iso_before = 0 THEN
    RAISE EXCEPTION 'get_public_storefront(text) has no "%" product filter; repair the store isolation (0085) before adding the SEO metadata', iso;
  END IF;

  has_columns := position('s.meta_title' IN def) > 0 AND position('s.meta_description' IN def) > 0;
  has_keys := position('''meta_title'', v_store.meta_title' IN def) > 0
          AND position('''meta_description'', v_store.meta_description' IN def) > 0;
  IF has_columns AND has_keys THEN
    RETURN; -- already patched: nothing to do
  END IF;
  IF position('meta_title' IN def) > 0 OR position('meta_description' IN def) > 0 THEN
    RAISE EXCEPTION 'get_public_storefront(text) holds only part of the SEO metadata change; fix it by hand';
  END IF;

  -- Each anchor must be found exactly once.
  SELECT count(*) INTO hits FROM regexp_matches(def, select_anchor, 'g');
  IF hits <> 1 THEN
    RAISE EXCEPTION 'get_public_storefront(text): the store SELECT was found % times (expected 1)', hits;
  END IF;
  SELECT count(*) INTO hits FROM regexp_matches(def, key_anchor, 'g');
  IF hits <> 1 THEN
    RAISE EXCEPTION 'get_public_storefront(text): the currency key was found % times (expected 1)', hits;
  END IF;

  fixed := regexp_replace(def, select_anchor, '\1, s.meta_title, s.meta_description\2');
  fixed := regexp_replace(
    fixed, key_anchor,
    '\1' || E'\n    ' || '''meta_title'', v_store.meta_title,' || E'\n    ' || '''meta_description'', v_store.meta_description,');

  iso_after := (length(fixed) - length(replace(fixed, iso, ''))) / length(iso);
  IF fixed = def OR iso_after <> iso_before
     OR position('s.meta_title, s.meta_description' IN fixed) = 0
     OR position('''meta_description'', v_store.meta_description,' IN fixed) = 0
     OR fixed NOT LIKE '%SECURITY DEFINER%' OR fixed NOT LIKE '%STABLE%' OR fixed NOT LIKE '%search_path%' THEN
    RAISE EXCEPTION 'get_public_storefront(text) could not be patched safely';
  END IF;

  EXECUTE fixed;

  -- CREATE OR REPLACE keeps these; check, so a different outcome rolls the whole migration back.
  PERFORM 1 FROM pg_proc p
  WHERE p.oid = fn::oid
    AND p.prosecdef IS NOT DISTINCT FROM b_secdef
    AND p.provolatile IS NOT DISTINCT FROM b_volatile
    AND p.proconfig::text IS NOT DISTINCT FROM b_config
    AND p.proowner = b_owner
    AND p.proacl::text IS NOT DISTINCT FROM b_acl
    AND position(iso IN pg_get_functiondef(p.oid)) > 0
    AND position('s.meta_title' IN pg_get_functiondef(p.oid)) > 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'get_public_storefront(text): owner, privileges, security attributes or store filters changed while patching';
  END IF;
END;
$$;
