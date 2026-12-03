-- Custom migration: store-level data isolation, phase 4b (per-store uniqueness, settings and jobs). Needs 0085.
--
-- 1. Uniqueness is per STORE, not per tenant: two stores of one organization can have the same product slug, SKU, customer e-mail, order
--    number, discount code... (the constraints keep their names, so the API's error messages are unchanged).
-- 2. The settings tables (Razorpay, COD, shipping origin and preferences, tax, marketing, order counter) have one row per STORE:
--    PRIMARY KEY (store_id). Each store has its own payment keys and its own order numbers.
-- 3. The SQL functions that read those settings (and the cart and discount functions) work on the store the request is pinned to
--    (`effective_store_id()`): the signed-in user's chosen store, or the store the checkout role is pinned to. A flow that pinned no
--    store sees none of them (fail closed): webhooks and jobs pin the store they work for.
-- 4. Job lists name the store (not only the tenant), so a job works one store at a time.
-- 5. Inserts no longer fall back to "the oldest store": a row takes the store the request is pinned to, else the store of its parent row
--    (order -> its items, history, payments...). Only the database owner (seeds, admin tools) may still omit it, and gets the oldest store.

-- The store a function works for: the signed-in user's chosen store (access checked), or the store the checkout role is pinned to.
CREATE FUNCTION public.effective_store_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN (SELECT auth.uid()) IS NOT NULL THEN public.current_store_id() ELSE public.pinned_store_id() END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.effective_store_id() FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.effective_store_id() TO authenticated, storeforge_checkout;
--> statement-breakpoint

-- Writes to these tables name the store as their conflict target (ON CONFLICT (store_id, ...)), which needs the right to read that column; several
-- of them only grant specific columns. A store id is not a secret (the person already names it in every request).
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
BEGIN
  FOREACH t IN ARRAY tables LOOP
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format('GRANT SELECT (store_id) ON public.%I TO authenticated, storeforge_checkout', t);
  END LOOP;
END;
$$;
--> statement-breakpoint

-- 2. Settings: one row per store ----------------------------------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_cod_config', 'tenant_marketing_settings', 'tenant_order_counters', 'tenant_razorpay_config',
                           'tenant_shipping_origin', 'tenant_shipping_preferences', 'tenant_tax_settings'] LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', t, t || '_pkey');
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I PRIMARY KEY (store_id)', t, t || '_pkey');
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (tenant_id)', t || '_tenant_idx', t);
  END LOOP;
END;
$$;
--> statement-breakpoint

-- 1. Uniqueness per store ---------------------------------------------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  -- table, existing name (kept), new columns, optional predicate
  swaps text[][] := ARRAY[
    ['abandoned_carts', 'ac_tenant_cart_key', 'store_id, cart_key_hash', ''],
    ['categories', 'categories_tenant_id_slug_key', 'store_id, slug', ''],
    ['collections', 'collections_tenant_id_slug_key', 'store_id, slug', ''],
    ['products', 'products_tenant_id_slug_key', 'store_id, slug', ''],
    ['products', 'products_tenant_id_sku_key', 'store_id, sku', 'sku IS NOT NULL'],
    ['product_variants', 'product_variants_tenant_id_sku_key', 'store_id, sku', 'sku IS NOT NULL'],
    ['customers', 'customers_tenant_id_email_key', 'store_id, lower(email)', ''],
    ['customer_accounts', 'customer_accounts_tenant_email_key', 'store_id, lower(email)', ''],
    ['orders', 'orders_tenant_id_order_number_key', 'store_id, order_number', ''],
    ['orders', 'orders_tenant_idempotency_key', 'store_id, idempotency_key', 'idempotency_key IS NOT NULL'],
    ['discount_codes', 'dc_tenant_code_key', 'store_id, code', ''],
    ['promotional_campaigns', 'pc_tenant_name_key', 'store_id, lower(name)', ''],
    ['shipping_zones', 'shipping_zones_tenant_name_key', 'store_id, name', ''],
    ['shipping_zone_areas', 'shipping_zone_areas_city_key', 'store_id, state_code, city', 'kind = ''city'''],
    ['shipping_zone_areas', 'shipping_zone_areas_country_key', 'store_id', 'kind = ''country'''],
    ['shipping_zone_areas', 'shipping_zone_areas_state_key', 'store_id, state_code', 'kind = ''state'''],
    ['shipping_zone_areas', 'shipping_zone_areas_postal_key', 'store_id, postal_code', 'kind = ''postal_code'''],
    ['tenant_carrier_connections', 'tcc_tenant_provider_key', 'store_id, provider_code', ''],
    ['tenant_carrier_connections', 'tcc_one_default_per_tenant', 'store_id', 'is_default'],
    ['marketing_integrations', 'mi_tenant_provider_key', 'store_id, provider_code', ''],
    ['catalog_hierarchies', 'catalog_hierarchies_one_per_tenant_idx', 'store_id', '']
  ];
  i integer;
BEGIN
  FOR i IN 1 .. array_length(swaps, 1) LOOP
    CONTINUE WHEN to_regclass(format('public.%I', swaps[i][1])) IS NULL;
    -- the old rule may be a constraint or a plain unique index
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', swaps[i][1], swaps[i][2]);
    EXECUTE format('DROP INDEX IF EXISTS public.%I', swaps[i][2]);
    EXECUTE format('CREATE UNIQUE INDEX %I ON public.%I (%s)%s', swaps[i][2], swaps[i][1], swaps[i][3],
                   CASE WHEN swaps[i][4] = '' THEN '' ELSE ' WHERE ' || swaps[i][4] END);
  END LOOP;
END;
$$;
--> statement-breakpoint

-- 3. Functions that read per-store settings, carts and discounts ---------------------------------------------------------------------
-- Rewritten from their current text: every lookup `... tenant_id = p_tenant` also names the store the request is pinned to.
DO $$
DECLARE
  fn text;
  def text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['get_razorpay_credentials', 'razorpay_accepts_payments', 'record_razorpay_verification', 'set_razorpay_enabled',
                            'public_tracking_config', 'record_marketing_integration_validation', 'set_marketing_integration_enabled',
                            'mark_cart_converted', 'open_cart_recovery', 'checkpoint_abandoned_cart', 'delete_abandoned_cart',
                            'discount_usage', 'redeem_discount'] LOOP
    SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = fn;
    CONTINUE WHEN def IS NULL;
    def := regexp_replace(def, '((?:[a-z]+\.)?)tenant_id = p_tenant', '\1tenant_id = p_tenant AND \1store_id = public.effective_store_id()', 'g');
    def := replace(def, 'ON CONFLICT (tenant_id, cart_key_hash)', 'ON CONFLICT (store_id, cart_key_hash)');
    EXECUTE def;
  END LOOP;

  -- the retention job reads each cart's own store's settings
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'purge_stale_abandoned_carts';
  IF def IS NOT NULL THEN
    EXECUTE replace(def, 's.tenant_id = c.tenant_id', 's.store_id = c.store_id');
  END IF;
END;
$$;
--> statement-breakpoint

-- Every store of a tenant that has Razorpay keys, for a payment webhook: it finds which store an event belongs to by checking the
-- signature against each store's own secret (only the right one verifies). Only for the pinned tenant.
CREATE FUNCTION public.get_razorpay_credentials_all(p_tenant uuid)
RETURNS TABLE (store_id uuid, key_id text, secret_ciphertext text, iv text, auth_tag text, key_version smallint,
               webhook_secret_ciphertext text, webhook_secret_iv text, webhook_secret_auth_tag text, webhook_secret_key_version smallint,
               enabled boolean, verification_status text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.store_id, c.key_id, c.secret_ciphertext, c.iv, c.auth_tag, c.key_version,
         c.webhook_secret_ciphertext, c.webhook_secret_iv, c.webhook_secret_auth_tag, c.webhook_secret_key_version,
         c.enabled, c.verification_status
  FROM public.tenant_razorpay_config c
  WHERE c.tenant_id = p_tenant AND p_tenant = public.pinned_tenant_id()
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_razorpay_credentials_all(uuid) FROM public, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_razorpay_credentials_all(uuid) TO storeforge_checkout;
--> statement-breakpoint

-- 4. Job lists name the store -------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.stores_with_expired_reservations(p_limit integer)
RETURNS TABLE (tenant_id uuid, store_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT DISTINCT r.tenant_id, r.store_id
  FROM public.inventory_reservations r
  WHERE r.status = 'active' AND r.expires_at <= now()
  LIMIT greatest(1, least(coalesce(p_limit, 100), 500))
$$;
--> statement-breakpoint
CREATE FUNCTION public.stores_needing_payment_reconciliation(p_limit integer)
RETURNS TABLE (tenant_id uuid, store_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT x.tenant_id, x.store_id FROM (
    SELECT t.tenant_id, t.store_id FROM public.payment_transactions t
    WHERE t.provider = 'razorpay' AND t.status IN ('created', 'authorized', 'failed')
      AND t.updated_at < now() - interval '10 minutes' AND t.created_at > now() - interval '3 days'
    UNION
    SELECT r.tenant_id, r.store_id FROM public.refunds r
    WHERE r.status IN ('pending', 'processing') AND r.updated_at < now() - interval '10 minutes'
  ) x
  LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
$$;
--> statement-breakpoint
CREATE FUNCTION public.stores_needing_shipment_sync(p_limit integer, p_stale_minutes integer)
RETURNS TABLE (tenant_id uuid, store_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT s.tenant_id, s.store_id FROM public.shipments s
  WHERE s.status IN ('created', 'picked_up', 'in_transit', 'out_for_delivery', 'undelivered', 'returning')
    AND s.awb IS NOT NULL
    AND (s.last_synced_at IS NULL OR s.last_synced_at < now() - make_interval(mins => p_stale_minutes))
  GROUP BY s.tenant_id, s.store_id
  ORDER BY min(coalesce(s.last_synced_at, 'epoch'::timestamptz))
  LIMIT p_limit
$$;
--> statement-breakpoint
CREATE FUNCTION public.shipments_for_carrier_webhook_stores(p_provider text, p_awbs text[])
RETURNS TABLE (tenant_id uuid, store_id uuid, shipment_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT s.tenant_id, s.store_id, s.id FROM public.shipments s
  WHERE s.provider_code = p_provider AND s.awb = ANY (p_awbs)
    AND s.status IN ('created', 'picked_up', 'in_transit', 'out_for_delivery', 'undelivered', 'returning')
  LIMIT 20
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stores_with_expired_reservations(integer), public.stores_needing_payment_reconciliation(integer),
  public.stores_needing_shipment_sync(integer, integer), public.shipments_for_carrier_webhook_stores(text, text[]) FROM public, anon, authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.stores_with_expired_reservations(integer), public.stores_needing_payment_reconciliation(integer),
  public.stores_needing_shipment_sync(integer, integer), public.shipments_for_carrier_webhook_stores(text, text[]) TO storeforge_checkout;
--> statement-breakpoint

-- 5. No silent default store ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fill_store_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  j jsonb := to_jsonb(NEW);
  pair text[];
  parents text[][] := ARRAY[
    ['order_id', 'orders'], ['shipment_id', 'shipments'], ['payment_transaction_id', 'payment_transactions'],
    ['payment_id', 'payment_transactions'], ['transaction_id', 'payment_transactions'], ['refund_id', 'refunds'],
    ['product_id', 'products'], ['variant_id', 'product_variants'], ['customer_id', 'customers'],
    ['customer_account_id', 'customer_accounts'], ['account_id', 'customer_accounts'], ['zone_id', 'shipping_zones'],
    ['method_id', 'shipping_methods'], ['shipping_method_id', 'shipping_methods'], ['discount_id', 'discount_codes'],
    ['discount_code_id', 'discount_codes'], ['campaign_id', 'promotional_campaigns'], ['collection_id', 'collections'],
    ['category_id', 'categories'], ['cart_id', 'abandoned_carts'], ['connection_id', 'tenant_carrier_connections'],
    ['integration_id', 'marketing_integrations'], ['hierarchy_id', 'catalog_hierarchies'], ['level_id', 'catalog_levels'],
    ['node_id', 'catalog_nodes']
  ];
  found uuid;
BEGIN
  IF NEW.store_id IS NULL THEN
    NEW.store_id := nullif(current_setting('app.store_id', true), '')::uuid;
  END IF;
  -- a child row belongs to the store of its parent
  IF NEW.store_id IS NULL THEN
    FOREACH pair SLICE 1 IN ARRAY parents LOOP
      CONTINUE WHEN (j ->> pair[1]) IS NULL OR to_regclass('public.' || pair[2]) IS NULL;
      EXECUTE format('SELECT store_id FROM public.%I WHERE id = $1 AND tenant_id = $2', pair[2])
        INTO found USING (j ->> pair[1])::uuid, NEW.tenant_id;
      IF found IS NOT NULL THEN
        NEW.store_id := found;
        EXIT;
      END IF;
    END LOOP;
  END IF;
  -- Only the database owner (seeds, admin tools) may leave the store out, and gets the oldest one. Every application role must name it.
  IF NEW.store_id IS NULL AND session_user NOT IN ('storeforge_app', 'authenticator', 'authenticated', 'anon', 'storeforge_checkout') THEN
    SELECT s.id INTO NEW.store_id FROM public.stores s
    WHERE s.tenant_id = NEW.tenant_id AND s.status <> 'archived' ORDER BY s.created_at, s.id LIMIT 1;
  END IF;
  IF NEW.store_id IS NULL THEN
    RAISE EXCEPTION 'store_required' USING ERRCODE = '23502', DETAIL = 'A row of a store must say which store it belongs to.';
  END IF;
  RETURN NEW;
END;
$$;
