-- Custom migration: store-level data isolation, phase 3 (the store must be named). Needs 0083.
--
-- 1. current_store_id() no longer falls back to the tenant's oldest store: a session works in the store it NAMED (`app.store_id`), and only
--    if it has access to it; otherwise it works in none and sees no store data. The API now refuses a store-specific request without
--    X-Store-Id (400 STORE_REQUIRED), so the fallback is no longer needed.
-- 2. store_has_money_data(): whether ONE store has products or orders. Currency is per store now (each store has its own catalog and
--    orders), so the currency lock must look at that store only, whichever store the request is working in.
--
-- (The insert trigger fill_store_id() keeps its fallback for the guest-checkout and webhook roles, which have no signed-in user; the
-- storefront phase pins their store and removes it.)

CREATE OR REPLACE FUNCTION public.current_store_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id
  FROM public.stores s
  WHERE s.id = nullif(current_setting('app.store_id', true), '')::uuid
    AND s.status <> 'archived'
    AND public.has_store_access(s.id)
$$;
--> statement-breakpoint

CREATE FUNCTION public.store_has_money_data(p_store uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.has_store_access(p_store)
    AND (EXISTS (SELECT 1 FROM public.products p WHERE p.store_id = p_store)
      OR EXISTS (SELECT 1 FROM public.orders o WHERE o.store_id = p_store))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.store_has_money_data(uuid) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.store_has_money_data(uuid) TO authenticated;
