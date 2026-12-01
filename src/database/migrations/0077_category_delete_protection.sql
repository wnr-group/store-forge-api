-- Custom migration: category management, step 3. The database itself now refuses to delete a category that still has
-- subcategories or products, so nothing that bypasses the API (an SQL console, a script) can quietly detach them.
--
-- Until now two foreign keys said ON DELETE SET NULL:
--   categories.parent_id  -> categories.id   (deleting a parent turned its children into top-level categories)
--   products.category_id  -> categories.id   (deleting a category left its products without a main category)
-- Both silently changed other rows. The API no longer relies on that: DELETE /categories/:id refuses (409) while a category has
-- dependencies, or moves them first when the caller says where (childrenTo / productsTo), all in one transaction.
--
-- NO ACTION (not RESTRICT) is checked at the end of the statement, so deleting a whole organization, which cascades into all of
-- these tables, still works.
--
-- The parent link also becomes tenant-composite, like every other catalog child: a category can never point at a parent of another
-- organization, even for a privileged writer. (parent_id NULL, a top-level category, is not checked.)

-- Pre-flight: the composite key would reject such a row halfway through, so say what to fix first.
DO $preflight$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad
  FROM public.categories c
  JOIN public.categories p ON p.id = c.parent_id
  WHERE c.tenant_id <> p.tenant_id;
  IF bad > 0 THEN
    RAISE EXCEPTION '% category(ies) have a parent in another organization (categories.parent_id). Fix or clear them before migrating.', bad;
  END IF;
END
$preflight$;
--> statement-breakpoint

ALTER TABLE "categories" DROP CONSTRAINT "categories_parent_id_categories_id_fk";
--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_parent_fk"
  FOREIGN KEY ("tenant_id", "parent_id") REFERENCES "public"."categories"("tenant_id", "id")
  ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE "products" DROP CONSTRAINT "products_category_id_categories_id_fk";
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_category_id_categories_id_fk"
  FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id")
  ON DELETE no action ON UPDATE no action;
