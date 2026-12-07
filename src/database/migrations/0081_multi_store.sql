-- Custom migration: multi-store management.
--
-- 1. stores can be ARCHIVED (reversible; never deleted) and can redirect their generated address to the primary custom domain.
-- 2. store_domains: custom domains per store. OWNERSHIP verification (DNS TXT) and ROUTING activation (DNS points at the host,
--    HTTPS answers) are two separate states, because adding a domain here does not activate DNS or SSL on Vercel.
-- 3. 'stores' becomes a plan limit. Archived stores do NOT count. A plan without a 'stores' row stays unlimited, so no
--    existing plan changes behaviour until a Platform Admin sets a number.
-- Purely additive: no existing row changes.

-- 1. Archiving ----------------------------------------------------------------------------------------------------------------
ALTER TABLE "stores" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "archived_from_status" text;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "redirect_to_primary_domain" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stores" DROP CONSTRAINT "stores_status_check";--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_status_check" CHECK ("status" in ('active', 'inactive', 'suspended', 'archived'));--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_archived_check" CHECK (
  ("status" = 'archived') = ("archived_at" is not null)
  AND ("status" = 'archived') = ("archived_from_status" is not null)
  AND ("archived_from_status" is null or "archived_from_status" in ('active', 'inactive')));--> statement-breakpoint
GRANT UPDATE (archived_at, archived_from_status, redirect_to_primary_domain) ON public.stores TO authenticated;
--> statement-breakpoint
-- Listings filter by tenant and state, newest first.
CREATE INDEX "stores_tenant_status_created_idx" ON "stores" USING btree ("tenant_id", "status", "created_at");--> statement-breakpoint

-- 2. Store domains ------------------------------------------------------------------------------------------------------------
CREATE TABLE "store_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"verification_status" text DEFAULT 'pending' NOT NULL,
	"verification_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"routing_status" text DEFAULT 'pending' NOT NULL,
	"routing_checked_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_domains_store_domain_key" UNIQUE("store_id","domain"),
	CONSTRAINT "store_domains_domain_check" CHECK (char_length("domain") <= 253 AND "domain" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$'),
	CONSTRAINT "store_domains_token_check" CHECK ("verification_token" ~ '^[a-f0-9]{32,64}$'),
	CONSTRAINT "store_domains_verification_check" CHECK ("verification_status" in ('pending', 'verified', 'failed')),
	CONSTRAINT "store_domains_routing_check" CHECK ("routing_status" in ('pending', 'dns_detected', 'active')),
	CONSTRAINT "store_domains_verified_at_check" CHECK (("verification_status" = 'verified') = ("verified_at" is not null)),
	CONSTRAINT "store_domains_primary_verified_check" CHECK (NOT "is_primary" OR "verification_status" = 'verified'),
	CONSTRAINT "store_domains_routing_verified_check" CHECK ("routing_status" = 'pending' OR "verification_status" = 'verified')
);
--> statement-breakpoint
ALTER TABLE "store_domains" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "store_domains" ADD CONSTRAINT "store_domains_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The store must belong to the same tenant: a domain can never point at another organization's store.
ALTER TABLE "store_domains" ADD CONSTRAINT "store_domains_store_fk" FOREIGN KEY ("tenant_id","store_id") REFERENCES "public"."stores"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Ownership is global: a domain can be VERIFIED by one store only. (Unverified claims are inert: they serve nothing and can never
-- verify while another store owns the domain, so nobody can block a domain by claiming it first.)
CREATE UNIQUE INDEX "store_domains_verified_domain_key" ON "store_domains" USING btree ("domain") WHERE "verification_status" = 'verified';--> statement-breakpoint
CREATE UNIQUE INDEX "store_domains_one_primary_idx" ON "store_domains" USING btree ("store_id") WHERE "is_primary";--> statement-breakpoint
CREATE INDEX "store_domains_tenant_store_idx" ON "store_domains" USING btree ("tenant_id","store_id");--> statement-breakpoint
CREATE INDEX "store_domains_domain_idx" ON "store_domains" USING btree ("domain");--> statement-breakpoint
CREATE TRIGGER store_domains_set_updated_at
  BEFORE UPDATE ON public.store_domains
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint

REVOKE ALL ON public.store_domains FROM public, anon, authenticated;
--> statement-breakpoint
GRANT SELECT, DELETE ON public.store_domains TO authenticated;
--> statement-breakpoint
GRANT INSERT ON public.store_domains TO authenticated;
--> statement-breakpoint
-- Whatever an INSERT says, a new domain starts unverified, not primary and not routed: only a later, checked UPDATE can change that.
CREATE FUNCTION public.store_domains_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.is_primary := false;
  NEW.verification_status := 'pending';
  NEW.verified_at := NULL;
  NEW.routing_status := 'pending';
  NEW.routing_checked_at := NULL;
  NEW.last_checked_at := NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER store_domains_before_insert
  BEFORE INSERT ON public.store_domains
  FOR EACH ROW EXECUTE FUNCTION public.store_domains_before_insert();
--> statement-breakpoint
GRANT UPDATE (is_primary, verification_status, verified_at, routing_status, routing_checked_at, last_checked_at) ON public.store_domains TO authenticated;
--> statement-breakpoint
CREATE POLICY store_domains_select_members ON public.store_domains
  FOR SELECT TO authenticated
  USING (public.is_tenant_member(tenant_id));
--> statement-breakpoint
CREATE POLICY store_domains_insert_admins ON public.store_domains
  FOR INSERT TO authenticated
  WITH CHECK (public.has_tenant_role(tenant_id, array['owner', 'admin']));
--> statement-breakpoint
CREATE POLICY store_domains_update_admins ON public.store_domains
  FOR UPDATE TO authenticated
  USING (public.has_tenant_role(tenant_id, array['owner', 'admin']))
  WITH CHECK (public.has_tenant_role(tenant_id, array['owner', 'admin']));
--> statement-breakpoint
CREATE POLICY store_domains_delete_admins ON public.store_domains
  FOR DELETE TO authenticated
  USING (public.has_tenant_role(tenant_id, array['owner', 'admin']));
--> statement-breakpoint

-- Public host lookups (anonymous; same pattern as get_public_store_by_subdomain). Only VERIFIED domains of ACTIVE stores of
-- ACTIVE organizations resolve; anything else is "not found" in every case. A request arriving on the domain already proves it is routed.
CREATE FUNCTION public.get_public_store_by_domain(p_domain text)
RETURNS TABLE (slug text, public_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.slug, t.public_id
  FROM public.store_domains d
  JOIN public.stores s ON s.id = d.store_id AND s.tenant_id = d.tenant_id
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE p_domain IS NOT NULL
    AND char_length(p_domain) <= 253
    AND d.domain = p_domain
    AND d.verification_status = 'verified'
    AND s.status = 'active'
    AND t.status = 'active';
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_public_store_by_domain(text) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_public_store_by_domain(text) TO authenticated;
--> statement-breakpoint

-- Where the generated address should send visitors: the primary domain, only when the store opted in AND the domain is verified AND
-- live (routing_status = 'active'). Redirecting to a domain that is not serving yet would take the store offline.
CREATE FUNCTION public.get_public_store_redirect_domain(p_subdomain text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT d.domain
  FROM public.stores s
  JOIN public.tenants t ON t.id = s.tenant_id
  JOIN public.store_domains d ON d.store_id = s.id AND d.is_primary
  WHERE p_subdomain IS NOT NULL
    AND s.subdomain = p_subdomain
    AND s.status = 'active'
    AND t.status = 'active'
    AND s.redirect_to_primary_domain
    AND d.verification_status = 'verified'
    AND d.routing_status = 'active';
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.get_public_store_redirect_domain(text) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.get_public_store_redirect_domain(text) TO authenticated;
--> statement-breakpoint

-- Lets the API refuse a domain another store has already verified, without exposing other organizations' rows (RLS hides them).
-- Answers only yes/no for one domain, and only to a signed-in user.
CREATE FUNCTION public.store_domain_is_claimed(p_domain text, p_store_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING errcode = '28000';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.store_domains d
    WHERE d.domain = p_domain AND d.verification_status = 'verified' AND d.store_id <> p_store_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.store_domain_is_claimed(text, uuid) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.store_domain_is_claimed(text, uuid) TO authenticated;
--> statement-breakpoint

-- 3. 'stores' plan limit ------------------------------------------------------------------------------------------------------
-- Same body as 0063 plus the 'stores' count. Archived stores are not counted.
CREATE OR REPLACE FUNCTION public.tenant_usage_counts(p_tenant uuid, p_keys text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT (public.is_tenant_member(p_tenant) OR public.is_platform_admin()) OR session_user = 'authenticator' THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;
  RETURN jsonb_build_object(
    'products', CASE WHEN p_keys IS NULL OR 'products' = ANY (p_keys) THEN
      (SELECT count(*) FROM public.products x WHERE x.tenant_id = p_tenant) END,
    'staff_accounts', CASE WHEN p_keys IS NULL OR 'staff_accounts' = ANY (p_keys) THEN
      (SELECT count(*) FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.role <> 'owner' AND m.status = 'active') END,
    'orders_per_month', CASE WHEN p_keys IS NULL OR 'orders_per_month' = ANY (p_keys) THEN
      (SELECT count(*) FROM public.orders o
       WHERE o.tenant_id = p_tenant AND o.placed_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc') END,
    'stores', CASE WHEN p_keys IS NULL OR 'stores' = ANY (p_keys) THEN
      (SELECT count(*) FROM public.stores s WHERE s.tenant_id = p_tenant AND s.status <> 'archived') END,
    'storage_bytes', CASE WHEN p_keys IS NOT NULL AND 'storage_bytes' = ANY (p_keys) THEN public.tenant_storage_bytes(p_tenant) END
  );
END;
$$;
