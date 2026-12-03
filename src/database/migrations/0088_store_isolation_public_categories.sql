-- Custom migration: store-level data isolation for the public category functions of 0078. Needs 0078 and 0085.
--
-- get_public_categories(slug) and get_public_category(slug, category slug) were written when a tenant's categories were shared by all of its
-- stores: they looked categories up by tenant only, so a store's storefront would list the categories (and product counts) of every OTHER store
-- of the same organization. Categories belong to one store now (0082), so both functions also filter by the store they were asked for.
--
-- Same technique as 0085: each function is rewritten from its current text, so nothing else about it changes (owner, grants, return type, limits).
-- The migration fails if a rewrite changed nothing, so a function can never silently stay tenant-wide.
--
-- No table, column, index, policy or data changes. Rolling it back by hand: re-run the two function statements of 0078.

DO $$
DECLARE
  def text;
  fixed text;
BEGIN
  -- get_public_categories: the store is looked up into v_tenant only; keep its id too and filter both tree walks and the final read.
  SELECT pg_get_functiondef(p.oid) INTO def
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'get_public_categories';
  IF def IS NOT NULL THEN
    fixed := def;
    fixed := replace(fixed, 'v_tenant uuid;', 'v_tenant uuid;' || E'\n' || '  v_store_id uuid;');
    fixed := replace(fixed, 'SELECT s.tenant_id INTO v_tenant', 'SELECT s.tenant_id, s.id INTO v_tenant, v_store_id');
    fixed := regexp_replace(fixed, '(\m[a-z]+)\.tenant_id = v_tenant\M', '\1.tenant_id = v_tenant AND \1.store_id = v_store_id', 'g');
    IF fixed = def OR fixed NOT LIKE '%v_store_id%' OR fixed NOT LIKE '%.store_id = v_store_id%' THEN
      RAISE EXCEPTION 'get_public_categories could not be made store-specific';
    END IF;
    EXECUTE fixed;
  END IF;

  -- get_public_category: already reads the store into a record; carry its id and filter every lookup by it (same rewrite as 0085).
  SELECT pg_get_functiondef(p.oid) INTO def
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'get_public_category';
  IF def IS NOT NULL THEN
    fixed := def;
    fixed := regexp_replace(fixed, 'SELECT s\.tenant_id, ', 'SELECT s.id, s.tenant_id, ');
    fixed := regexp_replace(fixed, '(\m[a-z]+)\.tenant_id = v_store\.tenant_id', '\1.tenant_id = v_store.tenant_id AND \1.store_id = v_store.id', 'g');
    IF fixed = def OR fixed NOT LIKE '%.store_id = v_store.id%' THEN
      RAISE EXCEPTION 'get_public_category could not be made store-specific';
    END IF;
    EXECUTE fixed;
  END IF;
END;
$$;
