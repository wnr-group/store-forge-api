-- Custom migration: explicit section colours for theme presets.
--
-- Some themes hard-code colours in their footer, announcement bar and bands. A preset lists the colours it wants in those
-- places as [{doc, type, key, value}]. Applying a preset writes them into the store's own drafts, but only where the merchant
-- has not changed the colour. Purely additive: every existing preset gets an empty list.
-- Idempotent: this file was renumbered from 0079, so a database that already ran it under the old number must not fail.

ALTER TABLE "theme_presets" ADD COLUMN IF NOT EXISTS "section_colors" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "theme_presets" ADD CONSTRAINT "theme_presets_section_colors_check" CHECK (jsonb_typeof("section_colors") = 'array' and octet_length("section_colors"::text) <= 8192);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
