-- Custom migration: store-level data isolation, phase 6 (functions found by the whole-surface matrix). Needs 0086.
--
-- These SECURITY DEFINER functions read a store's data by tenant only, and run as the table owner, so row level security does not
-- limit them: the analytics reports showed every store of an organization in each store, and the carrier settings of one store could be
-- read and changed from another. They now work on the store the request is pinned to (`effective_store_id()`), like the settings
-- functions of 0086, and answer nothing when no store is pinned.

DO $$
DECLARE
  fn text;
  def text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['report_counted_orders', 'report_counted_items', 'report_products', 'report_customers', 'order_refund_totals',
                            'get_carrier_credentials', 'record_carrier_verification', 'set_carrier_default', 'set_carrier_enabled'] LOOP
    SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = fn;
    CONTINUE WHEN def IS NULL;
    def := regexp_replace(def, '((?:[a-z]+\.)?)tenant_id = p_tenant', '\1tenant_id = p_tenant AND \1store_id = public.effective_store_id()', 'g');
    EXECUTE def;
  END LOOP;
END;
$$;
