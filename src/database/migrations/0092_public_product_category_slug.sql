-- Custom migration: give get_public_product() its `category_slug` key, in databases where it is missing.
--
-- Why this exists. The storefront builds a product's category breadcrumb from `product.category_slug`. 0078 adds that key, but a
-- database whose migration log already holds newer entries than 0078's journal timestamp never ran 0078 (Drizzle runs only entries
-- NEWER than the latest one logged), so its get_public_product() still answers without the key. Such a database has the
-- function of the abandoned catalog hierarchy (it also returns `part_number`) with the store isolation of 0085 on top. This
-- migration adds only the missing key and nothing else.
--
-- The function is PATCHED IN PLACE, never redefined: the live definition is read with pg_get_functiondef and exactly two
-- insertions are made, so `part_number`, every other response field, every filter (including each tenant/store filter pair of
-- 0085), the owner, the privileges, SECURITY DEFINER, STABLE and the empty search_path stay the live function's own.
--
--   1. the select list gets `(SELECT c.slug ...) AS category_slug`, read from the same primary category (products.category_id)
--      and with the same conditions as `category_name`, directly after it;
--   2. the returned product JSON gets `'category_slug', v_product.category_slug`, directly after `category_name`.
--
-- It changes nothing, and succeeds, when the function already has both (a database that ran 0078, or this migration before).
-- It refuses to run, and rolls back, when:
--   - get_public_product(text, text) does not exist;
--   - a tenant filter lost its `store_id = v_store.id` partner (or there is none): repair the store isolation first;
--   - only one of the two insertions is already there, or `category_slug` appears in some other form;
--   - either anchor text is missing or occurs more than once;
--   - the result differs from the live text by more than the two insertions;
--   - the owner, privileges, security attributes, `part_number` or the filters changed while patching.
--
-- No table, column, index, policy or data changes. Rolling it back by hand: remove the two insertions the same way.

DO $$
DECLARE
  fn regprocedure := to_regprocedure('public.get_public_product(text, text)');
  def text;
  fixed text;
  b_secdef boolean;
  b_volatile "char";
  b_config text;
  b_owner oid;
  b_acl text;
  tenant_filter constant text := 'tenant_id = v_store.tenant_id';
  store_filter constant text := 'store_id = v_store.id';
  -- The category name is the last item of the select list; the slug goes right behind it, with the same conditions.
  select_anchor constant text :=
    '(SELECT c.name FROM public.categories c WHERE c.id = p.category_id AND c.tenant_id = p.tenant_id) AS category_name'
    || E'\n  INTO v_product';
  select_insert constant text :=
    E',\n         (SELECT c.slug FROM public.categories c WHERE c.id = p.category_id AND c.tenant_id = p.tenant_id) AS category_slug';
  key_anchor constant text := '''category_name'', v_product.category_name,';
  key_text constant text := '''category_slug'', v_product.category_slug';
  key_insert constant text := ' ' || key_text || ',';
  has_select boolean;
  has_key boolean;
  tenant_before int;
  store_before int;
  part_before int;
  hits int;
BEGIN
  IF fn IS NULL THEN
    RAISE EXCEPTION 'get_public_product(text, text) does not exist; it cannot be patched with category_slug';
  END IF;

  SELECT pg_get_functiondef(p.oid), p.prosecdef, p.provolatile, p.proconfig::text, p.proowner, p.proacl::text
  INTO def, b_secdef, b_volatile, b_config, b_owner, b_acl
  FROM pg_proc p WHERE p.oid = fn::oid;

  -- Store isolation must be in the function we extend: every tenant filter has its store filter. Never extend one that lost it.
  tenant_before := (length(def) - length(replace(def, tenant_filter, ''))) / length(tenant_filter);
  store_before := (length(def) - length(replace(def, store_filter, ''))) / length(store_filter);
  IF store_before = 0 OR store_before < tenant_before THEN
    RAISE EXCEPTION 'get_public_product(text, text) has % tenant filter(s) but % "%" filter(s); repair the store isolation (0085) before adding category_slug',
      tenant_before, store_before, store_filter;
  END IF;

  has_select := position('AS category_slug' IN def) > 0;
  has_key := position(key_text IN def) > 0; -- wherever it sits (0078 puts it on its own line)
  IF has_select AND has_key THEN
    RETURN; -- already there: nothing to do
  END IF;
  IF has_select OR has_key OR position('category_slug' IN def) > 0 THEN
    RAISE EXCEPTION 'get_public_product(text, text) holds only part of the category_slug change; fix it by hand';
  END IF;

  -- Each anchor must be found exactly once.
  hits := (length(def) - length(replace(def, select_anchor, ''))) / length(select_anchor);
  IF hits <> 1 THEN
    RAISE EXCEPTION 'get_public_product(text, text): the category_name select item was found % times (expected 1)', hits;
  END IF;
  hits := (length(def) - length(replace(def, key_anchor, ''))) / length(key_anchor);
  IF hits <> 1 THEN
    RAISE EXCEPTION 'get_public_product(text, text): the category_name JSON key was found % times (expected 1)', hits;
  END IF;

  part_before := (length(def) - length(replace(def, 'part_number', ''))) / length('part_number');

  fixed := replace(def, select_anchor, replace(select_anchor, E'\n  INTO v_product', select_insert || E'\n  INTO v_product'));
  fixed := replace(fixed, key_anchor, key_anchor || key_insert);

  -- Nothing but the two insertions may differ, and what must stay must stay.
  IF fixed = def
     OR length(fixed) - length(def) <> length(select_insert) + length(key_insert)
     OR (length(fixed) - length(replace(fixed, tenant_filter, ''))) / length(tenant_filter) <> tenant_before
     OR (length(fixed) - length(replace(fixed, store_filter, ''))) / length(store_filter) <> store_before
     OR (length(fixed) - length(replace(fixed, 'part_number', ''))) / length('part_number') <> part_before
     OR position('AS category_slug' IN fixed) = 0 OR position(key_text IN fixed) = 0
     OR fixed NOT LIKE '%SECURITY DEFINER%' OR fixed NOT LIKE '%STABLE%' OR fixed NOT LIKE '%search_path%' THEN
    RAISE EXCEPTION 'get_public_product(text, text) could not be patched safely';
  END IF;

  EXECUTE fixed;

  -- CREATE OR REPLACE keeps the owner and privileges; check, so any other outcome rolls the whole migration back.
  PERFORM 1 FROM pg_proc p
  WHERE p.oid = fn::oid
    AND p.prosecdef IS NOT DISTINCT FROM b_secdef
    AND p.provolatile IS NOT DISTINCT FROM b_volatile
    AND p.proconfig::text IS NOT DISTINCT FROM b_config
    AND p.proowner = b_owner
    AND p.proacl::text IS NOT DISTINCT FROM b_acl
    AND pg_get_functiondef(p.oid) = fixed;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'get_public_product(text, text): owner, privileges, security attributes or definition differ after patching';
  END IF;
END;
$$;
