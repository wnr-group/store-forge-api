-- Custom migration: store-level data isolation, phase 2 (database enforcement). Needs 0082.
--
-- 1. current_store_id(): the store the signed-in user is working in. The request tells the database which store it chose
--    (`app.store_id`) and which organization it is in (`app.tenant_id`); this function checks the choice against the user's access to
--    that store (the Owner of its tenant, or a member the Owner assigned in store_members) and returns it, or NULL. With no choice,
--    the tenant's oldest non-archived store is used. THAT FALLBACK IS TEMPORARY: the services phase makes the choice mandatory.
-- 2. A RESTRICTIVE row level security policy on every store-specific table: a signed-in user sees and writes only the rows of the store
--    from (1). It is ANDed with the existing policies, which keep deciding role and permissions. Nobody is exempt: Platform Admins
--    reach tenant data only through their own SECURITY DEFINER functions, never through these tables. The checkout role is not touched
--    here: guest checkout pins its store in the storefront phase.
-- 3. The same idea for the store management tables: `stores` and `store_domains` are visible/writable only for stores the user has access to.
-- 4. Child -> parent foreign keys that were (tenant_id, parent_id) now also carry store_id, so a child can never belong to a different
--    store than its parent. Same constraint names, same ON DELETE behaviour.
--
-- Not changed yet (they need the services/storefront phases, which also rewrite the SQL functions that depend on them): the tenant-wide
-- unique constraints (product slug, SKU, customer email, order number, discount code, ...) and the settings tables' PRIMARY KEY (tenant_id).

CREATE FUNCTION public.current_store_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id
  FROM public.stores s
  WHERE s.id = coalesce(
      nullif(current_setting('app.store_id', true), '')::uuid,
      (SELECT p.id FROM public.stores p
        WHERE p.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND p.status <> 'archived'
        ORDER BY p.created_at, p.id LIMIT 1))
    AND s.status <> 'archived'
    AND public.has_store_access(s.id)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.current_store_id() FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.current_store_id() TO authenticated;
--> statement-breakpoint

-- May the signed-in user work in this store? Written against `memberships` and `store_members` directly (not `stores`) so it is also
-- true for a store that is being created in the same statement.
CREATE FUNCTION public.can_access_store_row(p_tenant uuid, p_store uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT public.has_tenant_role(p_tenant, array['owner'])
    OR EXISTS (SELECT 1 FROM public.store_members sm WHERE sm.store_id = p_store AND sm.user_id = (SELECT auth.uid()))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.can_access_store_row(uuid, uuid) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.can_access_store_row(uuid, uuid) TO authenticated;
--> statement-breakpoint

-- The `categories` insert/update policies asked "does the parent exist in this tenant?" with a subquery on categories itself. Every policy of
-- this phase contains a sub-select (`(SELECT current_store_id())`), and Postgres refuses a policy that reaches its own table through a
-- sub-select ("infinite recursion detected in policy"). The same question is asked here by a SECURITY DEFINER helper instead; the
-- foreign key (tenant_id, store_id, parent_id) below also makes the parent belong to the same store.
CREATE FUNCTION public.category_exists_in_tenant(p_id uuid, p_tenant uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.categories c WHERE c.id = p_id AND c.tenant_id = p_tenant)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.category_exists_in_tenant(uuid, uuid) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.category_exists_in_tenant(uuid, uuid) TO authenticated;
--> statement-breakpoint
ALTER POLICY categories_insert_editors ON public.categories
  WITH CHECK (public.has_tenant_role(tenant_id, array['owner', 'admin', 'staff'])
    AND (parent_id IS NULL OR public.category_exists_in_tenant(parent_id, tenant_id)));
--> statement-breakpoint
ALTER POLICY categories_update_editors ON public.categories
  WITH CHECK (public.has_tenant_role(tenant_id, array['owner', 'admin', 'staff'])
    AND (parent_id IS NULL OR public.category_exists_in_tenant(parent_id, tenant_id)));
--> statement-breakpoint

CREATE POLICY stores_store_access ON public.stores
  AS RESTRICTIVE FOR ALL TO authenticated
  USING (public.can_access_store_row(tenant_id, id))
  WITH CHECK (public.can_access_store_row(tenant_id, id));
--> statement-breakpoint
CREATE POLICY store_domains_store_access ON public.store_domains
  AS RESTRICTIVE FOR ALL TO authenticated
  USING (public.can_access_store_row(tenant_id, store_id))
  WITH CHECK (public.can_access_store_row(tenant_id, store_id));
--> statement-breakpoint

DO $$
DECLARE
  t text;
  -- Tables whose rows belong to ONE store and are worked on one store at a time (0082), plus the tables that already had a store_id.
  tables text[] := ARRAY[
    'abandoned_carts', 'campaign_targets', 'carrier_connection_events', 'catalog_hierarchies', 'catalog_levels',
    'catalog_node_products', 'catalog_nodes', 'categories', 'collection_products', 'collections', 'customer_accounts',
    'customer_addresses', 'customer_sessions', 'customers', 'discount_code_targets', 'discount_codes', 'discount_redemptions',
    'inventory_adjustments', 'inventory_reservations', 'marketing_integration_events', 'marketing_integrations',
    'order_addresses', 'order_items', 'order_status_history', 'order_tax_lines', 'orders', 'payment_transactions',
    'payment_webhook_events', 'product_categories', 'product_images', 'product_options', 'product_variants', 'products',
    'promotional_campaigns', 'refunds', 'shipment_events', 'shipment_items', 'shipment_labels', 'shipments',
    'shipping_methods', 'shipping_rate_tiers', 'shipping_zone_areas', 'shipping_zones', 'tenant_carrier_connections',
    'tenant_cod_config', 'tenant_marketing_settings', 'tenant_order_counters', 'tenant_razorpay_config',
    'tenant_shipping_origin', 'tenant_shipping_preferences', 'tenant_tax_settings'
  ];
  already text[] := ARRAY[
    'attestations', 'change_ledger', 'draft_discard_audit', 'draft_review_requests', 'media_assets', 'product_presentations',
    'product_recommendations', 'product_reviews', 'reusable_sections', 'review_imports', 'store_pages', 'store_studio_rollout',
    'store_studio_rollout_events', 'store_studio_settings', 'store_template_settings', 'store_themes', 'studio_publishes',
    'template_assignments', 'template_versions', 'templates', 'web_vitals_daily'
  ];
  r record;
  m text[];
BEGIN
  FOREACH t IN ARRAY tables || already LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format(
      'CREATE POLICY store_scope ON public.%I AS RESTRICTIVE FOR ALL TO authenticated
         USING (store_id = (SELECT public.current_store_id()))
         WITH CHECK (store_id = (SELECT public.current_store_id()))', t);
  END LOOP;

  -- Child -> parent foreign keys of the form FOREIGN KEY (tenant_id, <cols>) REFERENCES parent (tenant_id, <cols>) between two store tables.
  FOR r IN
    SELECT c.conname, cl.relname AS child, pl.relname AS parent, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_class pl ON pl.oid = c.confrelid
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
      AND cl.relname = ANY (tables) AND pl.relname = ANY (tables)
      AND pg_get_constraintdef(c.oid) LIKE 'FOREIGN KEY (tenant_id, %'
  LOOP
    m := regexp_match(r.def, '^FOREIGN KEY \(tenant_id, ([^)]+)\) REFERENCES (?:public\.)?([a-z_]+)\(tenant_id, ([^)]+)\)(.*)$');
    IF m IS NULL THEN
      RAISE NOTICE 'foreign key % left as it is: %', r.conname, r.def;
      CONTINUE;
    END IF;
    -- The parent must be unique on (tenant_id, store_id, <referenced columns>) for the new key to point at it.
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %1$I ON public.%2$I (tenant_id, store_id, %3$s)',
      r.parent || '_ts_' || substr(md5(m[3]), 1, 8) || '_key', r.parent, m[3]);
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', r.child, r.conname);
    EXECUTE format(
      'ALTER TABLE public.%1$I ADD CONSTRAINT %2$I FOREIGN KEY (tenant_id, store_id, %3$s) REFERENCES public.%4$I (tenant_id, store_id, %5$s)%6$s',
      r.child, r.conname, m[1], m[2], m[3], m[4]);
  END LOOP;
END;
$$;
