-- Custom migration: store-level data isolation, phase 1 (schema).
--
-- Every store is an independent business unit. This migration gives each store-specific table a `store_id`, backfills it, makes it
-- NOT NULL and ties it to the tenant (composite foreign key (tenant_id, store_id) -> stores(tenant_id, id): a row can never point
-- at another tenant's store). It also adds `store_members`, the list of stores each non-owner member may work in.
--
-- Existing rows all go to the tenant's OLDEST store (the one every current screen already treats as "the" store).
--
-- What this phase deliberately does NOT do (later phases, with the code that needs them):
--   * the old tenant-wide unique constraints stay (they still block e.g. the same product slug in two stores of one tenant);
--   * the composite child -> parent foreign keys do not carry store_id yet;
--   * row level security does not look at store_id yet; the settings tables keep PRIMARY KEY (tenant_id).
-- Until the services set `store_id` themselves, `fill_store_id()` fills it on INSERT: from the request's selected store
-- (`app.store_id`), else the tenant's oldest non-archived store. That fallback is TEMPORARY and is removed in the services phase.
--
-- Shared by the whole tenant, on purpose (no store_id): tenants, memberships, tenant_subscriptions, plan overrides, billing_*,
-- signup_orders, stores and store_domains themselves, and the tables that already have a store_id.

-- Fills store_id on INSERT. SECURITY DEFINER only so it can read `stores` whatever role inserts (checkout, webhooks, jobs); it returns
-- only the row being written and takes no input but that row.
CREATE FUNCTION public.fill_store_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.store_id IS NULL THEN
    NEW.store_id := nullif(current_setting('app.store_id', true), '')::uuid;
  END IF;
  IF NEW.store_id IS NULL THEN
    SELECT s.id INTO NEW.store_id
    FROM public.stores s
    WHERE s.tenant_id = NEW.tenant_id AND s.status <> 'archived'
    ORDER BY s.created_at, s.id
    LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fill_store_id() FROM public, anon, authenticated;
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
BEGIN
  FOREACH t IN ARRAY tables LOOP
    -- The catalog_* tables exist only in databases that predate these migrations (nothing in the code uses them): skipped when absent.
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS store_id uuid', t);
    -- The backfill is not a business event: audit and append-only triggers must not fire for it.
    EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER USER', t);
    EXECUTE format(
      'UPDATE public.%1$I x SET store_id = (SELECT s.id FROM public.stores s WHERE s.tenant_id = x.tenant_id ORDER BY s.created_at, s.id LIMIT 1) WHERE x.store_id IS NULL', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER USER', t);
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN store_id SET NOT NULL', t);
    EXECUTE format(
      'ALTER TABLE public.%1$I ADD CONSTRAINT %2$I FOREIGN KEY (tenant_id, store_id) REFERENCES public.stores (tenant_id, id) ON DELETE NO ACTION',
      t, t || '_store_fk');
    EXECUTE format('CREATE INDEX %2$I ON public.%1$I (store_id)', t, t || '_store_id_idx');
    EXECUTE format(
      'CREATE TRIGGER %2$I BEFORE INSERT ON public.%1$I FOR EACH ROW EXECUTE FUNCTION public.fill_store_id()', t, t || '_fill_store');
  END LOOP;
END;
$$;
--> statement-breakpoint

-- Which stores a member may work in. The Owner needs no rows: the Owner reaches every store of the tenant. Existing members keep the access
-- they have today: they are given every store the tenant already has.
CREATE TABLE "store_members" (
	"store_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_members_pkey" PRIMARY KEY("store_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "store_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "store_members" ADD CONSTRAINT "store_members_store_fk" FOREIGN KEY ("tenant_id","store_id") REFERENCES "public"."stores"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The member must belong to the same tenant, and leaving the tenant removes the access.
ALTER TABLE "store_members" ADD CONSTRAINT "store_members_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."memberships"("tenant_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "store_members_user_idx" ON "store_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "store_members_tenant_idx" ON "store_members" USING btree ("tenant_id");--> statement-breakpoint

INSERT INTO public.store_members (store_id, tenant_id, user_id)
SELECT s.id, m.tenant_id, m.user_id
FROM public.memberships m
JOIN public.stores s ON s.tenant_id = m.tenant_id
WHERE m.role <> 'owner'
ON CONFLICT DO NOTHING;
--> statement-breakpoint

REVOKE ALL ON public.store_members FROM public, anon, authenticated;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.store_members TO authenticated;
--> statement-breakpoint
CREATE POLICY store_members_select ON public.store_members
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id));
--> statement-breakpoint
CREATE POLICY store_members_insert_owner ON public.store_members
  FOR INSERT TO authenticated
  WITH CHECK (public.has_tenant_role(tenant_id, array['owner']));
--> statement-breakpoint
CREATE POLICY store_members_delete_owner ON public.store_members
  FOR DELETE TO authenticated
  USING (public.has_tenant_role(tenant_id, array['owner']));
--> statement-breakpoint

-- May the signed-in user work in this store? The Owner of its tenant always; anyone else only when the Owner assigned them.
-- Used by the store-level policies of the next phase; answers only about the caller.
CREATE FUNCTION public.has_store_access(p_store uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.stores s
    JOIN public.memberships m ON m.tenant_id = s.tenant_id AND m.user_id = (SELECT auth.uid()) AND m.status = 'active'
    WHERE s.id = p_store
      AND (m.role = 'owner' OR EXISTS (SELECT 1 FROM public.store_members sm WHERE sm.store_id = s.id AND sm.user_id = m.user_id)))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.has_store_access(uuid) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.has_store_access(uuid) TO authenticated;
