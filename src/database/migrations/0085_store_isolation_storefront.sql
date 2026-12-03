-- Custom migration: store-level data isolation, phase 4a (the storefront and guest checkout). Needs 0084.
--
-- 1. get_checkout_store(slug) also returns the store's id, so a shopper's request can be pinned to ONE store.
-- 2. The checkout role (guest checkout, payment confirmation) can be pinned to a store as well as a tenant (`app.store_id`). While a store is
--    pinned, a RESTRICTIVE policy on every store-specific table shows and accepts only that store's rows. A flow that names no store
--    (the scheduled jobs and payment webhooks, which work across a tenant's stores) keeps its tenant-wide view for now; a pin that is not
--    a store of the pinned tenant sees nothing at all.
-- 3. The public read functions (get_public_*) look up products, collections, variants, images... of the store they were asked for, not of
--    every store of its tenant.
-- 4. Legacy public functions that nothing in this code base calls and that read across stores are closed to the public.

-- 1. ------------------------------------------------------------------------------------------------------------------------------
DROP FUNCTION public.get_checkout_store(text);
--> statement-breakpoint
CREATE FUNCTION public.get_checkout_store(p_slug text)
RETURNS TABLE (tenant_id uuid, currency text, store_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.tenant_id, s.currency, s.id
  FROM public.stores s
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.slug = p_slug AND s.status = 'active' AND t.status = 'active'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_checkout_store(text) FROM public, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_checkout_store(text) TO storeforge_checkout;
--> statement-breakpoint

-- 2. ------------------------------------------------------------------------------------------------------------------------------
-- True while no store is pinned (the flow works across the pinned tenant's stores).
CREATE FUNCTION public.store_pin_unset()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(nullif(current_setting('app.store_id', true), ''), '') = ''
$$;
--> statement-breakpoint
-- The pinned store, only if it is a store of the pinned tenant; NULL for a pin that is not (which matches no row).
CREATE FUNCTION public.pinned_store_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id
  FROM public.stores s
  WHERE s.id = nullif(current_setting('app.store_id', true), '')::uuid
    AND s.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.store_pin_unset() FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.pinned_store_id() FROM public, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.store_pin_unset() TO storeforge_checkout;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.pinned_store_id() TO storeforge_checkout;
--> statement-breakpoint

DO $$
DECLARE
  t text;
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
  fn text;
  def text;
BEGIN
  FOREACH t IN ARRAY tables LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format(
      'CREATE POLICY store_pin ON public.%I AS RESTRICTIVE FOR ALL TO storeforge_checkout
         USING ((SELECT public.store_pin_unset()) OR store_id = (SELECT public.pinned_store_id()))
         WITH CHECK ((SELECT public.store_pin_unset()) OR store_id = (SELECT public.pinned_store_id()))', t);
  END LOOP;

  -- 3. Each public read asks for ONE store: every lookup of that store's business data now also filters by the store, not only by the
  -- tenant. The functions are rewritten from their current text so that nothing else about them changes (owner, grants, return type).
  FOREACH fn IN ARRAY ARRAY['get_public_storefront', 'get_public_collections', 'get_public_collection', 'get_public_product',
                            'get_public_template_layout', 'get_public_product_reviews', 'get_public_landing_page'] LOOP
    SELECT pg_get_functiondef(p.oid) INTO def
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = fn;
    CONTINUE WHEN def IS NULL;
    -- the store record must carry the store's id
    def := regexp_replace(def, 'SELECT s\.tenant_id, ', 'SELECT s.id, s.tenant_id, ');
    -- `x.tenant_id = v_store.tenant_id` -> also `x.store_id = v_store.id` (where the store is already named this only repeats the condition)
    def := regexp_replace(def, '(\m[a-z]+)\.tenant_id = v_store\.tenant_id', '\1.tenant_id = v_store.tenant_id AND \1.store_id = v_store.id', 'g');
    -- the functions that keep the ids in separate variables
    def := regexp_replace(def, '(\m[a-z]+)\.tenant_id = v_tenant_id', '\1.tenant_id = v_tenant_id AND \1.store_id = v_store_id', 'g');
    def := regexp_replace(def, 'WHERE tenant_id = v_tenant_id AND product_id', 'WHERE tenant_id = v_tenant_id AND store_id = v_store_id AND product_id', 'g');
    EXECUTE def;
  END LOOP;

  -- 4. Old catalogue-tree functions: not used by this code base, they read every store of a tenant. Closed to the public (they exist only in
  -- databases that predate these migrations).
  FOR fn IN SELECT p.oid::regprocedure::text FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('get_public_catalog_node', 'get_public_catalog_tree')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM public, anon, authenticated', fn);
  END LOOP;
END;
$$;
