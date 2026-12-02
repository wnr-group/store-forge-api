-- Custom migration: explicit section colours for theme presets.
--
-- Some themes hard-code colours in their footer, announcement bar and bands. A preset lists the colours it wants in those
-- places as [{doc, type, key, value}]. Applying a preset writes them into the store's own drafts, but only where the merchant
-- has not changed the colour. Purely additive: every existing preset gets an empty list.

ALTER TABLE "theme_presets" ADD COLUMN "section_colors" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "theme_presets" ADD CONSTRAINT "theme_presets_section_colors_check" CHECK (jsonb_typeof("section_colors") = 'array' and octet_length("section_colors"::text) <= 8192);
