-- Theme version history (Shopify-style releases).
--
-- A release is an immutable snapshot of the whole live theme at the moment something was published: which version of every page and
-- shared part (home, product, collection, header, footer, announcement, theme settings) was live, the applied theme and preset, and
-- a copy of every product's published design settings. The manifest points at `template_versions` rows, which are insert-only
-- themselves, so no document is copied and nothing can drift.
--
--   theme_releases        one row per publish / restore-publish. Insert-only: the request role has no UPDATE or DELETE grant and a
--                         trigger refuses UPDATE for every role. (DELETE is not trigger-blocked, so deleting a tenant or store still cascades.)
--   theme_draft_backups   the draft a restore replaced, kept so unpublished work is never lost. Insert-only like the releases.
--   theme_pending_restores  "this draft came from release N": set by a restore, read and cleared by the next theme publish, so the
--                         release it creates can say "restored from vN". One row per store, mutable.
--
-- Existing stores get their history back-filled from template_versions (versions published together form one release).

CREATE TABLE "theme_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	-- Strictly increasing per store, assigned by the trigger below.
	"release_number" integer NOT NULL,
	-- publish: an ordinary publish. restore: a publish of a draft that was loaded from an older release. migration: back-filled history.
	"source" text NOT NULL,
	"restored_from" uuid,
	"label" text,
	"manifest" jsonb NOT NULL,
	-- Set by the trigger from the signed-in user.
	"published_by" uuid,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "theme_releases_store_number_key" UNIQUE("store_id", "release_number"),
	CONSTRAINT "theme_releases_store_id_id_key" UNIQUE("store_id", "id"),
	CONSTRAINT "theme_releases_number_check" CHECK ("release_number" >= 1),
	CONSTRAINT "theme_releases_source_check" CHECK ("source" in ('publish', 'restore', 'migration')),
	CONSTRAINT "theme_releases_restore_source_check" CHECK (("source" = 'restore') = ("restored_from" is not null)),
	CONSTRAINT "theme_releases_label_check" CHECK ("label" is null or char_length("label") <= 80),
	CONSTRAINT "theme_releases_manifest_check" CHECK (jsonb_typeof("manifest") = 'object'
      and jsonb_typeof("manifest" -> 'templates') = 'object'
      and octet_length("manifest"::text) <= 16777216)
);
--> statement-breakpoint
ALTER TABLE "theme_releases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "theme_releases" ADD CONSTRAINT "theme_releases_store_fk" FOREIGN KEY ("tenant_id","store_id") REFERENCES "public"."stores"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_releases" ADD CONSTRAINT "theme_releases_restored_from_fk" FOREIGN KEY ("store_id","restored_from") REFERENCES "public"."theme_releases"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

CREATE TABLE "theme_draft_backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"document" jsonb NOT NULL,
	-- The draft revision that was replaced.
	"revision" integer NOT NULL,
	"reason" text NOT NULL,
	-- The release whose restore replaced the draft.
	"release_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "theme_draft_backups_reason_check" CHECK ("reason" in ('restore')),
	CONSTRAINT "theme_draft_backups_document_check" CHECK (jsonb_typeof("document") = 'object')
);
--> statement-breakpoint
ALTER TABLE "theme_draft_backups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "theme_draft_backups" ADD CONSTRAINT "theme_draft_backups_store_fk" FOREIGN KEY ("tenant_id","store_id") REFERENCES "public"."stores"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_draft_backups" ADD CONSTRAINT "theme_draft_backups_template_fk" FOREIGN KEY ("template_id") REFERENCES "public"."templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_draft_backups" ADD CONSTRAINT "theme_draft_backups_release_fk" FOREIGN KEY ("store_id","release_id") REFERENCES "public"."theme_releases"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "theme_draft_backups_store_idx" ON "theme_draft_backups" USING btree ("store_id", "created_at" DESC);--> statement-breakpoint

CREATE TABLE "theme_pending_restores" (
	"store_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	"restored_by" uuid,
	"restored_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "theme_pending_restores" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "theme_pending_restores" ADD CONSTRAINT "theme_pending_restores_store_fk" FOREIGN KEY ("tenant_id","store_id") REFERENCES "public"."stores"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_pending_restores" ADD CONSTRAINT "theme_pending_restores_release_fk" FOREIGN KEY ("store_id","release_id") REFERENCES "public"."theme_releases"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

-- Grants: read for members; the release and the backup are INSERT only (no UPDATE, no DELETE).
REVOKE ALL ON public.theme_releases, public.theme_draft_backups, public.theme_pending_restores FROM public, anon, authenticated;--> statement-breakpoint
GRANT SELECT ON public.theme_releases, public.theme_draft_backups, public.theme_pending_restores TO authenticated;--> statement-breakpoint
GRANT INSERT (tenant_id, store_id, source, restored_from, label, manifest) ON public.theme_releases TO authenticated;--> statement-breakpoint
GRANT INSERT (tenant_id, store_id, template_id, document, revision, reason, release_id) ON public.theme_draft_backups TO authenticated;--> statement-breakpoint
GRANT INSERT (tenant_id, store_id, release_id) ON public.theme_pending_restores TO authenticated;--> statement-breakpoint
GRANT UPDATE (release_id) ON public.theme_pending_restores TO authenticated;--> statement-breakpoint
GRANT DELETE ON public.theme_pending_restores TO authenticated;--> statement-breakpoint

-- Row level security: members read their own organization's rows; writing follows the design permission (a release is the act of
-- publishing, a backup and a pending marker are draft writes). store_scope then limits every request to the store it named.
CREATE POLICY theme_releases_select_members ON public.theme_releases FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id));--> statement-breakpoint
CREATE POLICY theme_releases_insert_publishers ON public.theme_releases FOR INSERT TO authenticated
  WITH CHECK (public.has_module_access(tenant_id, 'design', 'publish'));--> statement-breakpoint
CREATE POLICY theme_draft_backups_select_members ON public.theme_draft_backups FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id));--> statement-breakpoint
CREATE POLICY theme_draft_backups_insert_editors ON public.theme_draft_backups FOR INSERT TO authenticated
  WITH CHECK (public.has_module_access(tenant_id, 'design', 'write'));--> statement-breakpoint
CREATE POLICY theme_pending_restores_select_members ON public.theme_pending_restores FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id));--> statement-breakpoint
CREATE POLICY theme_pending_restores_insert_editors ON public.theme_pending_restores FOR INSERT TO authenticated
  WITH CHECK (public.has_module_access(tenant_id, 'design', 'write'));--> statement-breakpoint
CREATE POLICY theme_pending_restores_update_editors ON public.theme_pending_restores FOR UPDATE TO authenticated
  USING (public.has_module_access(tenant_id, 'design', 'write'))
  WITH CHECK (public.has_module_access(tenant_id, 'design', 'write'));--> statement-breakpoint
CREATE POLICY theme_pending_restores_delete_editors ON public.theme_pending_restores FOR DELETE TO authenticated
  USING (public.has_module_access(tenant_id, 'design', 'write'));--> statement-breakpoint

CREATE POLICY store_scope ON public.theme_releases AS RESTRICTIVE FOR ALL TO authenticated
  USING (store_id = (SELECT public.current_store_id()))
  WITH CHECK (store_id = (SELECT public.current_store_id()));--> statement-breakpoint
CREATE POLICY store_scope ON public.theme_draft_backups AS RESTRICTIVE FOR ALL TO authenticated
  USING (store_id = (SELECT public.current_store_id()))
  WITH CHECK (store_id = (SELECT public.current_store_id()));--> statement-breakpoint
CREATE POLICY store_scope ON public.theme_pending_restores AS RESTRICTIVE FOR ALL TO authenticated
  USING (store_id = (SELECT public.current_store_id()))
  WITH CHECK (store_id = (SELECT public.current_store_id()));--> statement-breakpoint

-- Release numbers are strictly increasing per store (an advisory lock per store serializes two publishes) and the publisher is
-- the signed-in user, which the client cannot choose. A privileged connection (the back-fill below) keeps the values it supplies.
CREATE FUNCTION public.theme_releases_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('theme-release:' || NEW.store_id::text, 0));
  NEW.release_number := (SELECT coalesce(max(r.release_number), 0) + 1 FROM public.theme_releases r WHERE r.store_id = NEW.store_id);
  IF auth.uid() IS NOT NULL THEN
    NEW.published_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER theme_releases_before_insert
  BEFORE INSERT ON public.theme_releases
  FOR EACH ROW EXECUTE FUNCTION public.theme_releases_before_insert();--> statement-breakpoint

CREATE FUNCTION public.theme_draft_backups_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    NEW.created_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER theme_draft_backups_before_insert
  BEFORE INSERT ON public.theme_draft_backups
  FOR EACH ROW EXECUTE FUNCTION public.theme_draft_backups_before_insert();--> statement-breakpoint

CREATE FUNCTION public.theme_pending_restores_before_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.restored_at := now();
  IF auth.uid() IS NOT NULL THEN
    NEW.restored_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER theme_pending_restores_before_write
  BEFORE INSERT OR UPDATE ON public.theme_pending_restores
  FOR EACH ROW EXECUTE FUNCTION public.theme_pending_restores_before_write();--> statement-breakpoint

-- History never changes, whoever asks (the grants already keep the request role out; this also stops a privileged connection by mistake).
CREATE FUNCTION public.theme_history_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION '% is immutable history: rows are never updated', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER theme_releases_immutable
  BEFORE UPDATE ON public.theme_releases
  FOR EACH ROW EXECUTE FUNCTION public.theme_history_immutable();--> statement-breakpoint
CREATE TRIGGER theme_draft_backups_immutable
  BEFORE UPDATE ON public.theme_draft_backups
  FOR EACH ROW EXECUTE FUNCTION public.theme_history_immutable();--> statement-breakpoint

-- Who published: a member may read the name and e-mail of the people who published in their own organization (profiles are readable
-- only by their owner, so this narrow SECURITY DEFINER lookup stands in). It answers only for members of the caller's organization.
CREATE FUNCTION public.theme_release_publishers(p_tenant_id uuid, p_user_ids uuid[])
RETURNS TABLE (user_id uuid, full_name text, email text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  IF NOT public.is_tenant_member(p_tenant_id) THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;
  RETURN QUERY
  SELECT u.id, p.full_name, u.email::text
  FROM auth.users u
  LEFT JOIN public.profiles p ON p.id = u.id
  WHERE u.id = ANY (p_user_ids)
    AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = u.id);
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.theme_release_publishers(uuid, uuid[]) FROM public, anon;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.theme_release_publishers(uuid, uuid[]) TO authenticated;--> statement-breakpoint

-- Back-fill: every set of versions published together (they share one transaction timestamp) becomes one release. Its manifest lists,
-- for every page that existed then, the newest version published at or before that moment, so the release shows the whole theme as it was.
-- Oldest first, so the numbers follow time. Only stores with history get releases, and only once.
INSERT INTO public.theme_releases (tenant_id, store_id, source, label, manifest, published_by, published_at)
SELECT
  g.tenant_id,
  g.store_id,
  'migration',
  NULL,
  jsonb_build_object(
    'schemaVersion', 1,
    'templates', (
      SELECT coalesce(jsonb_object_agg(t.id::text, jsonb_build_object(
          'kind', t.kind, 'name', t.name, 'isDefault', t.is_default,
          'versionId', lv.id, 'versionNumber', lv.version_number)), '{}'::jsonb)
      FROM public.templates t
      JOIN LATERAL (
        SELECT v.id, v.version_number FROM public.template_versions v
        WHERE v.template_id = t.id AND v.published_at <= g.published_at
        ORDER BY v.version_number DESC LIMIT 1
      ) lv ON true
      WHERE t.tenant_id = g.tenant_id AND t.store_id = g.store_id AND t.status = 'active'
    ),
    'theme', NULL,
    'presentations', '{}'::jsonb
  ),
  g.published_by,
  g.published_at
FROM (
  SELECT tenant_id, store_id, published_at,
         (array_agg(published_by ORDER BY version_number) FILTER (WHERE published_by IS NOT NULL))[1] AS published_by
  FROM public.template_versions
  GROUP BY tenant_id, store_id, published_at
) g
WHERE NOT EXISTS (SELECT 1 FROM public.theme_releases r WHERE r.store_id = g.store_id)
ORDER BY g.store_id, g.published_at;
