-- Custom migration: theme presets.
--
-- A preset is a named set of design tokens (colours, typography, buttons, layout, product cards) for one catalogue theme.
-- Presets are GLOBAL and read-only for the app; `npm run db:seed:themes` writes them (privileged connection).
-- Applying a preset copies its tokens into the store's own theme_settings draft (the existing templates/template_versions
-- tables keep the draft, the revision lock and the published history), so nothing else is added for drafts or publishing.
-- store_themes only remembers which preset (and version) was last applied. Purely additive: no existing row changes.

CREATE TABLE "theme_presets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"theme_id" uuid NOT NULL,
	"preset_key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tokens" jsonb NOT NULL,
	"preview_image_url" text,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "theme_presets_theme_key_version_key" UNIQUE("theme_id","preset_key","version"),
	CONSTRAINT "theme_presets_key_check" CHECK ("preset_key" ~ '^[a-z][a-z0-9-]{1,39}$'),
	CONSTRAINT "theme_presets_name_check" CHECK (char_length(btrim("name")) between 1 and 60),
	CONSTRAINT "theme_presets_description_check" CHECK (char_length("description") <= 300),
	CONSTRAINT "theme_presets_version_check" CHECK ("version" >= 1),
	CONSTRAINT "theme_presets_status_check" CHECK ("status" in ('active', 'archived')),
	CONSTRAINT "theme_presets_preview_check" CHECK ("preview_image_url" is null or char_length("preview_image_url") <= 500),
	CONSTRAINT "theme_presets_tokens_check" CHECK (jsonb_typeof("tokens") = 'object' and octet_length("tokens"::text) <= 16384)
);
--> statement-breakpoint
ALTER TABLE "theme_presets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "theme_presets" ADD CONSTRAINT "theme_presets_theme_id_fk" FOREIGN KEY ("theme_id") REFERENCES "public"."themes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "theme_presets_theme_status_idx" ON "theme_presets" USING btree ("theme_id","status","sort_order");--> statement-breakpoint

ALTER TABLE "store_themes" ADD COLUMN "selected_preset_id" uuid;--> statement-breakpoint
ALTER TABLE "store_themes" ADD COLUMN "selected_preset_version" integer;--> statement-breakpoint
ALTER TABLE "store_themes" ADD CONSTRAINT "store_themes_selected_preset_fk" FOREIGN KEY ("selected_preset_id") REFERENCES "public"."theme_presets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_themes" ADD CONSTRAINT "store_themes_selected_preset_check" CHECK (("selected_preset_id" is null) = ("selected_preset_version" is null));--> statement-breakpoint

-- Privileges: deny by default. Any signed-in user may read the catalogue (like themes); only the owner connection writes.
REVOKE ALL ON public.theme_presets FROM public, anon, authenticated;
--> statement-breakpoint
GRANT SELECT ON public.theme_presets TO authenticated;
--> statement-breakpoint
GRANT INSERT (selected_preset_id, selected_preset_version) ON public.store_themes TO authenticated;
--> statement-breakpoint
GRANT UPDATE (selected_preset_id, selected_preset_version) ON public.store_themes TO authenticated;
--> statement-breakpoint
CREATE POLICY theme_presets_select_all ON public.theme_presets
  FOR SELECT TO authenticated
  USING (true);
--> statement-breakpoint

-- Choosing a preset is an update of store_themes, which must not look like applying a theme again: when a preset is set
-- and the theme itself is unchanged only updated_at moves (applying a theme always clears the preset, so it still counts), so applied_by/applied_at stay and a newer catalogue theme version does not block it.
CREATE OR REPLACE FUNCTION public.store_themes_before_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.selected_preset_id IS NOT NULL AND NEW.theme_id = OLD.theme_id AND NEW.theme_version = OLD.theme_version THEN
    NEW.applied_by := OLD.applied_by;
    NEW.applied_at := OLD.applied_at;
    NEW.updated_at := now();
    RETURN NEW;
  END IF;
  NEW.applied_by := auth.uid();
  NEW.applied_at := now();
  NEW.updated_at := now();
  -- Only a published theme, at its current version, can be applied.
  IF NOT EXISTS (SELECT 1 FROM public.themes t WHERE t.id = NEW.theme_id AND t.status = 'published' AND t.version = NEW.theme_version) THEN
    RAISE EXCEPTION 'THEME_NOT_AVAILABLE' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
