-- Custom migration: category management, step 1 (additive only).
--
-- 1. categories gains an image, a display order and an active flag.
-- 2. product_categories is the many-to-many link between products and categories. It will become the source of truth for
--    product-category assignments; products.category_id stays as the "primary category" for the storefront (kept in sync
--    by a later migration, 0076, together with the service code that writes the mapping).
-- 3. Every existing products.category_id is copied into the mapping, so existing data is preserved.
--
-- Nothing existing is changed: no column is dropped or retyped and no ON DELETE behaviour is touched.

-- Pre-flight: products.category_id is a single-column foreign key, so a privileged writer could have pointed a product at a
-- category of another organization. The mapping below uses tenant-composite keys and would reject that row halfway through,
-- so fail first with a message that says what to fix.
DO $preflight$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad
  FROM public.products p
  JOIN public.categories c ON c.id = p.category_id
  WHERE p.category_id IS NOT NULL AND c.tenant_id <> p.tenant_id;
  IF bad > 0 THEN
    RAISE EXCEPTION '% product(s) point at a category of another organization (products.category_id). Fix or clear them before migrating.', bad;
  END IF;
END
$preflight$;
--> statement-breakpoint

-- 1. categories ---------------------------------------------------------------------------------------------------
ALTER TABLE "categories" ADD COLUMN "image_path" text;
--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "display_order" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "is_active" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_display_order_check" CHECK ("display_order" >= 0);
--> statement-breakpoint
-- Same rule as collections: an image of a category lives under {tenant_id}/categories/{category_id}/ in the products bucket.
ALTER TABLE "categories" ADD CONSTRAINT "categories_image_path_check"
  CHECK ("image_path" IS NULL OR "image_path" LIKE "tenant_id"::text || '/categories/' || "id"::text || '/%');
--> statement-breakpoint
-- Children of one parent in display order (parent_id is NULL for top-level categories, so roots use this index too).
CREATE INDEX "categories_tenant_parent_order_idx" ON "categories" USING btree ("tenant_id", "parent_id", "display_order", "name");
--> statement-breakpoint
GRANT UPDATE (image_path, display_order, is_active) ON public.categories TO authenticated;
--> statement-breakpoint

-- 2. product_categories -------------------------------------------------------------------------------------------
CREATE TABLE "product_categories" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "product_id" uuid NOT NULL,
  "category_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "product_categories_tenant_product_category_key" UNIQUE ("tenant_id", "product_id", "category_id")
);
--> statement-breakpoint
ALTER TABLE "product_categories" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_tenant_id_tenants_id_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Deleting a product removes its assignments.
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_product_fk"
  FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products"("tenant_id", "id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- A category that still has assigned products cannot be deleted. NO ACTION blocks the delete like RESTRICT does, but is checked
-- at the end of the statement, so deleting a whole organization (which cascades into both tables) still works.
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_category_fk"
  FOREIGN KEY ("tenant_id", "category_id") REFERENCES "public"."categories"("tenant_id", "id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- "Which products are in this category" and the descendant joins. Lookups by product use the unique key above's leading columns.
CREATE INDEX "product_categories_category_product_idx" ON "product_categories" USING btree ("category_id", "product_id");
--> statement-breakpoint
CREATE INDEX "product_categories_product_id_idx" ON "product_categories" USING btree ("product_id");
--> statement-breakpoint

-- Privileges and RLS (same rules as collection_products; rows are never updated, only added and removed).
REVOKE ALL ON public.product_categories FROM public, anon, authenticated;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.product_categories TO authenticated;
--> statement-breakpoint
CREATE POLICY product_categories_select_members ON public.product_categories
  FOR SELECT TO authenticated USING (public.is_tenant_member(tenant_id));
--> statement-breakpoint
CREATE POLICY product_categories_insert_editors ON public.product_categories
  FOR INSERT TO authenticated WITH CHECK (public.has_tenant_role(tenant_id, array['owner', 'admin', 'staff']));
--> statement-breakpoint
CREATE POLICY product_categories_delete_editors ON public.product_categories
  FOR DELETE TO authenticated USING (public.has_tenant_role(tenant_id, array['owner', 'admin', 'staff']));
--> statement-breakpoint
-- Restrictive per-module gate (see 0018): a member needs the Products permission, like on every other catalog table.
CREATE POLICY product_categories_perm_select ON public.product_categories AS RESTRICTIVE
  FOR SELECT TO authenticated USING (public.has_module_access(tenant_id, 'products', 'read'));
--> statement-breakpoint
CREATE POLICY product_categories_perm_insert ON public.product_categories AS RESTRICTIVE
  FOR INSERT TO authenticated WITH CHECK (public.has_module_access(tenant_id, 'products', 'write'));
--> statement-breakpoint
CREATE POLICY product_categories_perm_delete ON public.product_categories AS RESTRICTIVE
  FOR DELETE TO authenticated USING (public.has_module_access(tenant_id, 'products', 'write'));
--> statement-breakpoint

-- 3. Backfill: every existing primary category becomes an assignment. Idempotent (0076 runs it again). ---------------
INSERT INTO public.product_categories (tenant_id, product_id, category_id)
SELECT p.tenant_id, p.id, p.category_id
FROM public.products p
WHERE p.category_id IS NOT NULL
ON CONFLICT (tenant_id, product_id, category_id) DO NOTHING;
