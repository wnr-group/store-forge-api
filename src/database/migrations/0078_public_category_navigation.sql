-- Custom migration: public category navigation. Shoppers can browse the store's EXISTING category hierarchy (categories,
-- parent_id, product_categories from 0075-0077); nothing new is stored. Same pattern as the public collection functions
-- (0014, 0027): SECURITY DEFINER, empty search_path, executable by `authenticated` only (the API calls them in a
-- transaction with no user identity, see withPublicContext()). The catalogue tables stay member-only under RLS; these
-- functions are the only way an anonymous caller sees categories, and they return active rows and public fields only.
--
--   * get_public_categories(slug): the active category tree of an active store of an active organization, as a flat list
--     (the API nests it). The walk starts at the top-level categories and never enters an inactive category, so an inactive
--     category hides its whole branch. A row already on the path is never visited again, and a category in a parent loop
--     is never reached from a top-level category, so a malformed hierarchy cannot loop or leak. product_count is the number
--     of ACTIVE products assigned directly to the category. At most 1000 categories (parents first, so only the deepest
--     levels can be cut).
--   * get_public_category(slug, category slug): one category and the active products assigned to it, as product cards in
--     the same shape as get_public_collection. NULL means the store is unknown, inactive or suspended. A category that is
--     unknown, inactive, below an inactive category or not connected to a top-level category (a loop) gives
--     {store, category: null, products: []}, so the API can tell "store not found" from "category not found". At most 48
--     products, by name then slug; the unique (tenant_id, product_id, category_id) key means a product appears once.
--   * get_public_product(slug, product slug) is replaced with its 0033 definition PLUS one key, `category_slug`: the slug of
--     the product's primary category (products.category_id), or null. It is read exactly like `category_name` (no
--     is_active filter, as before), so the two always describe the same category. Everything else is identical to 0033:
--     same signature and return type, filters, limits, ordering and privileges. CREATE OR REPLACE takes its attributes from
--     the statement, so STABLE, SECURITY DEFINER and the empty search_path are restated.
--
-- No table, column, index, policy or data changes. The lookups use existing indexes: categories_tenant_parent_order_idx,
-- categories_tenant_id_slug_key and product_categories_category_product_idx.

CREATE FUNCTION public.get_public_categories(p_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
BEGIN
  IF p_slug IS NULL OR NOT public.is_valid_store_slug(p_slug) THEN
    RETURN NULL;
  END IF;

  SELECT s.tenant_id INTO v_tenant
  FROM public.stores s
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.slug = p_slug AND s.status = 'active' AND t.status = 'active';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN coalesce((
    WITH RECURSIVE tree AS (
      SELECT c.id, 1 AS depth, ARRAY[c.id] AS path
      FROM public.categories c
      WHERE c.tenant_id = v_tenant AND c.parent_id IS NULL AND c.is_active
      UNION ALL
      SELECT c.id, tr.depth + 1, tr.path || c.id
      FROM public.categories c
      JOIN tree tr ON c.parent_id = tr.id
      WHERE c.tenant_id = v_tenant AND c.is_active AND NOT c.id = ANY (tr.path)
    )
    SELECT jsonb_agg(to_jsonb(x) ORDER BY x.depth, x.display_order, x.name, x.id)
    FROM (
      SELECT c.id, c.parent_id, c.name, c.slug, c.description, c.image_path, c.display_order, tr.depth,
             (SELECT count(*)::int
                FROM public.product_categories pc
                JOIN public.products p ON p.id = pc.product_id AND p.tenant_id = pc.tenant_id AND p.status = 'active'
               WHERE pc.category_id = c.id AND pc.tenant_id = c.tenant_id) AS product_count
      FROM tree tr
      JOIN public.categories c ON c.id = tr.id AND c.tenant_id = v_tenant
      ORDER BY tr.depth, c.display_order, c.name, c.id
      LIMIT 1000
    ) x
  ), '[]'::jsonb);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_public_categories(text) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_public_categories(text) TO authenticated;
--> statement-breakpoint

CREATE FUNCTION public.get_public_category(p_slug text, p_category_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_store record;
  v_category record;
  v_visible boolean;
  v_store_json jsonb;
BEGIN
  IF p_slug IS NULL OR NOT public.is_valid_store_slug(p_slug) THEN
    RETURN NULL;
  END IF;

  SELECT s.tenant_id, s.name, s.slug, s.description, s.logo_url, s.currency INTO v_store
  FROM public.stores s
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.slug = p_slug AND s.status = 'active' AND t.status = 'active';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_store_json := jsonb_build_object(
    'name', v_store.name, 'slug', v_store.slug, 'description', v_store.description,
    'logo_path', v_store.logo_url, 'currency', v_store.currency
  );

  IF p_category_slug IS NOT NULL THEN
    SELECT c.id, c.name, c.slug, c.description, c.image_path INTO v_category
    FROM public.categories c
    WHERE c.tenant_id = v_store.tenant_id AND c.slug = p_category_slug AND c.is_active;
  END IF;

  IF p_category_slug IS NULL OR NOT FOUND THEN
    RETURN jsonb_build_object('store', v_store_json, 'category', NULL, 'products', '[]'::jsonb);
  END IF;

  -- Visible only when the category and every category above it are active AND the chain ends at a top-level category.
  -- A parent loop never reaches a top-level category, so a category inside or below a loop is hidden.
  WITH RECURSIVE up AS (
    SELECT c.id, c.parent_id, c.is_active, ARRAY[c.id] AS path
    FROM public.categories c
    WHERE c.tenant_id = v_store.tenant_id AND c.id = v_category.id
    UNION ALL
    SELECT p.id, p.parent_id, p.is_active, u.path || p.id
    FROM public.categories p
    JOIN up u ON p.id = u.parent_id
    WHERE p.tenant_id = v_store.tenant_id AND NOT p.id = ANY (u.path)
  )
  SELECT bool_and(up.is_active) AND bool_or(up.parent_id IS NULL) INTO v_visible FROM up;

  IF NOT coalesce(v_visible, false) THEN
    RETURN jsonb_build_object('store', v_store_json, 'category', NULL, 'products', '[]'::jsonb);
  END IF;

  RETURN jsonb_build_object(
    'store', v_store_json,
    'category', jsonb_build_object(
      'id', v_category.id, 'name', v_category.name, 'slug', v_category.slug,
      'description', v_category.description, 'image_path', v_category.image_path
    ),
    'products', coalesce((
      SELECT jsonb_agg(to_jsonb(x) ORDER BY x.name, x.slug)
      FROM (
        SELECT p.name, p.slug, p.short_description, p.price_minor, p.compare_at_price_minor,
               (SELECT i.storage_path FROM public.product_images i
                 WHERE i.product_id = p.id AND i.tenant_id = p.tenant_id
                 ORDER BY i.is_primary DESC, i.position, i.id LIMIT 1) AS image_path,
               public.product_available(p.track_inventory, p.has_variants, p.quantity, p.id, p.tenant_id) AS available
        FROM public.product_categories pc
        JOIN public.products p ON p.id = pc.product_id AND p.tenant_id = pc.tenant_id AND p.status = 'active'
        WHERE pc.category_id = v_category.id AND pc.tenant_id = v_store.tenant_id
        ORDER BY p.name, p.slug
        LIMIT 48
      ) x
    ), '[]'::jsonb)
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_public_category(text, text) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_public_category(text, text) TO authenticated;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.get_public_product(p_slug text, p_product_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_store record;
  v_product record;
BEGIN
  IF p_slug IS NULL OR NOT public.is_valid_store_slug(p_slug) OR p_product_slug IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT s.tenant_id, s.name, s.slug, s.description, s.logo_url, s.currency INTO v_store
  FROM public.stores s
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.slug = p_slug AND s.status = 'active' AND t.status = 'active';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.id, p.category_id, p.name, p.slug, p.description, p.short_description, p.product_type, p.sku,
         p.price_minor, p.compare_at_price_minor, p.has_variants, p.track_inventory, p.quantity,
         (SELECT c.name FROM public.categories c WHERE c.id = p.category_id AND c.tenant_id = p.tenant_id) AS category_name,
         (SELECT c.slug FROM public.categories c WHERE c.id = p.category_id AND c.tenant_id = p.tenant_id) AS category_slug
  INTO v_product
  FROM public.products p
  WHERE p.tenant_id = v_store.tenant_id AND p.slug = p_product_slug AND p.status = 'active';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'store', jsonb_build_object(
      'name', v_store.name, 'slug', v_store.slug, 'description', v_store.description,
      'logo_path', v_store.logo_url, 'currency', v_store.currency
    ),
    'product', jsonb_build_object(
      'name', v_product.name, 'slug', v_product.slug, 'description', v_product.description,
      'short_description', v_product.short_description, 'product_type', v_product.product_type, 'sku', v_product.sku,
      'price_minor', v_product.price_minor, 'compare_at_price_minor', v_product.compare_at_price_minor,
      'has_variants', v_product.has_variants, 'category_name', v_product.category_name,
      'category_slug', v_product.category_slug,
      'available', public.product_available(v_product.track_inventory, v_product.has_variants, v_product.quantity, v_product.id, v_store.tenant_id)
    ),
    'presentation', (
      SELECT jsonb_strip_nulls(jsonb_build_object(
               'schemaVersion', pp.published -> 'schemaVersion',
               'gallery', pp.published -> 'gallery',
               'focalPoint', pp.published -> 'focalPoint',
               'hiddenBlocks', pp.published -> 'hiddenBlocks'))
      FROM public.product_presentations pp
      WHERE pp.product_id = v_product.id AND pp.tenant_id = v_store.tenant_id AND pp.published IS NOT NULL
    ),
    'images', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', i.id, 'path', i.storage_path, 'alt', i.alt_text, 'position', i.position, 'is_primary', i.is_primary)
                       ORDER BY i.is_primary DESC, i.position, i.id)
      FROM public.product_images i
      WHERE i.product_id = v_product.id AND i.tenant_id = v_store.tenant_id
    ), '[]'::jsonb),
    'options', coalesce((
      SELECT jsonb_agg(jsonb_build_object('name', o.name, 'values', to_jsonb(o."values")) ORDER BY o.position, o.name)
      FROM public.product_options o
      WHERE o.product_id = v_product.id AND o.tenant_id = v_store.tenant_id
    ), '[]'::jsonb),
    'variants', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', v.id, 'title', v.title, 'options', v.options, 'sku', v.sku,
               'price_minor', v.price_minor, 'compare_at_price_minor', v.compare_at_price_minor, 'image_id', v.image_id,
               'available', (NOT v_product.track_inventory OR v.quantity > 0))
             ORDER BY v.position, v.id)
      FROM public.product_variants v
      WHERE v.product_id = v_product.id AND v.tenant_id = v_store.tenant_id AND v.is_active
    ), '[]'::jsonb),
    'related', coalesce((
      SELECT jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC, x.slug)
      FROM (
        SELECT p.name, p.slug, p.short_description, p.price_minor, p.compare_at_price_minor, p.created_at,
               (SELECT i.storage_path FROM public.product_images i
                 WHERE i.product_id = p.id AND i.tenant_id = p.tenant_id
                 ORDER BY i.is_primary DESC, i.position, i.id LIMIT 1) AS image_path,
               public.product_available(p.track_inventory, p.has_variants, p.quantity, p.id, p.tenant_id) AS available
        FROM public.products p
        WHERE p.tenant_id = v_store.tenant_id AND p.status = 'active' AND p.id <> v_product.id
          AND (
            (v_product.category_id IS NOT NULL AND p.category_id = v_product.category_id)
            OR EXISTS (
              SELECT 1
              FROM public.collection_products mine
              JOIN public.collections c ON c.id = mine.collection_id AND c.tenant_id = mine.tenant_id AND c.status = 'active'
              JOIN public.collection_products theirs ON theirs.collection_id = mine.collection_id AND theirs.tenant_id = mine.tenant_id
              WHERE mine.product_id = v_product.id AND mine.tenant_id = v_store.tenant_id AND theirs.product_id = p.id
            )
          )
        ORDER BY p.created_at DESC, p.slug
        LIMIT 8
      ) x
    ), '[]'::jsonb)
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_public_product(text, text) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_public_product(text, text) TO authenticated;
