-- Content pages (About, Contact...) are now designed in the theme editor, so the separate "Pages" feature is removed:
-- its two public read functions and the store_pages table (policies, triggers, indexes and grants go with the table).
-- Irreversible: existing content pages are deleted. Apply it together with the API that no longer serves /store/pages.
DROP FUNCTION IF EXISTS public.get_public_pages(text);--> statement-breakpoint
DROP FUNCTION IF EXISTS public.get_public_page(text, text);--> statement-breakpoint
DROP TABLE IF EXISTS public.store_pages;
