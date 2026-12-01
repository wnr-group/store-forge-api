-- Custom migration: category management, step 2. product_categories becomes the source of truth for product-category
-- assignments; products.category_id stays as the product's PRIMARY category (the storefront and recommendations read it).
--
-- The rule: a product with a category_id must have an assignment (tenant_id, product_id, category_id) in
-- product_categories. It is a deferrable foreign key, checked at COMMIT, so one transaction may add the assignment and set
-- the primary category (or remove an assignment and pick another primary) in any order. Locking is the foreign key's own
-- (a shared lock on the referenced assignment row), so a concurrent change of the same product cannot slip through.
--
-- Deploy order: ship the API that keeps the two in step BEFORE applying this migration. The new API is safe with and
-- without it; the previous API (which sets category_id without writing an assignment) is not safe after it.

-- Catch up with every product saved since 0075 (idempotent, the same statement as 0075).
INSERT INTO public.product_categories (tenant_id, product_id, category_id)
SELECT p.tenant_id, p.id, p.category_id
FROM public.products p
WHERE p.category_id IS NOT NULL
ON CONFLICT (tenant_id, product_id, category_id) DO NOTHING;
--> statement-breakpoint

-- MATCH SIMPLE (the default): a product without a primary category (category_id NULL) is not checked.
-- ON DELETE NO ACTION: an assignment that is a product's primary category cannot be removed unless the product gets another
-- primary category (or none) in the same transaction. Deleting the product itself, or its whole organization, still works:
-- the referencing product row is gone by the time the check runs.
ALTER TABLE "products" ADD CONSTRAINT "products_primary_category_fk"
  FOREIGN KEY ("tenant_id", "id", "category_id")
  REFERENCES "public"."product_categories"("tenant_id", "product_id", "category_id")
  ON DELETE no action ON UPDATE no action
  DEFERRABLE INITIALLY DEFERRED;
