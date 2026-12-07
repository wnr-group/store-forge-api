-- Free plan, and self-service plan purchase (Freemium).
--
-- A new customer can now open their dashboard without paying: sign-up puts them on the seeded `free` plan (price 0, which the sign-up flow
-- already settles at once). The Free plan includes none of the store-running features; the customer buys a paid plan from the dashboard
-- when they want them.
--
--   1. The `free` plan row, with its limits: one store, no staff, no products (the catalogue is locked on it anyway) and a small storage
--      allowance (for the store logo).
--   2. Three new feature keys, `catalog_management`, `order_management` and `storefront_design` (they gate the products, orders and
--      storefront areas of the dashboard). Every EXISTING plan gets all three switched on, so no current customer loses anything. The
--      Free plan has none of them.
--   3. Buying a plan from the dashboard reuses the invoice and Razorpay payment flow: the Owner asks for a plan, the API issues an invoice
--      for it (`plan_change_plan_id` says which plan the invoice buys), the Owner pays it through the existing pay and verify endpoints,
--      and settling that invoice (checked payment only, never the browser's word) puts the tenant on the plan, active, from now.
--      Allowed for a Free, trialing or expired subscription. A paid plan that is active or past due, and a cancelled subscription, stay
--      with the Platform Admin and the renewal flow.
--   4. An unpaid plan-purchase invoice never counts towards "overdue": the renewal job ignores it, and voids it once it is a day past due.

-- 1. The Free plan --------------------------------------------------------------------------------------------------------------------
INSERT INTO public.plans (code, name, description, status, is_default, is_unrestricted, sort_order, monthly_price_minor, yearly_price_minor, trial_days)
SELECT 'free', 'Free',
       'Explore your dashboard and set up your store. Upgrade to unlock your catalog, orders and storefront.',
       'active', false, false, -1, 0, 0, 0
WHERE NOT EXISTS (SELECT 1 FROM public.plans p WHERE p.code = 'free');
--> statement-breakpoint

INSERT INTO public.plan_limits (plan_id, limit_key, soft_limit, hard_limit)
SELECT p.id, v.limit_key, NULL, v.hard_limit
FROM public.plans p
CROSS JOIN (VALUES ('stores', 1::bigint), ('staff_accounts', 0::bigint), ('products', 0::bigint), ('storage_bytes', 26214400::bigint)) AS v(limit_key, hard_limit)
WHERE p.code = 'free'
ON CONFLICT DO NOTHING;
--> statement-breakpoint

-- 2. The new feature keys: on for every existing plan, absent (off) for Free ----------------------------------------------------------------
INSERT INTO public.plan_features (plan_id, feature_key, enabled)
SELECT p.id, k.feature_key, true
FROM public.plans p
CROSS JOIN (VALUES ('catalog_management'), ('order_management'), ('storefront_design')) AS k(feature_key)
WHERE p.code <> 'free'
ON CONFLICT DO NOTHING;
--> statement-breakpoint

-- 3. Plan-purchase invoices -----------------------------------------------------------------------------------------------------------
-- The plan a paid invoice puts the tenant on. NULL for every ordinary (renewal) invoice. No foreign key: invoices are financial records that
-- outlive anything they mention, like the tenant name they copy.
ALTER TABLE public.billing_invoices ADD COLUMN plan_change_plan_id uuid;
--> statement-breakpoint

-- The same immutability as before, now including the new column.
CREATE OR REPLACE FUNCTION public.billing_invoices_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'invoice_immutable' USING errcode = '42501';
  END IF;
  IF (NEW.id, NEW.number, NEW.tenant_id, NEW.tenant_name, NEW.subscription_id, NEW.plan_code, NEW.plan_name, NEW.billing_interval,
      NEW.description, NEW.period_start, NEW.period_end, NEW.currency, NEW.subtotal_minor, NEW.tax_rate_bps, NEW.tax_minor,
      NEW.total_minor, NEW.seller, NEW.issued_at, NEW.due_at, NEW.created_by, NEW.plan_change_plan_id)
     IS DISTINCT FROM
     (OLD.id, OLD.number, OLD.tenant_id, OLD.tenant_name, OLD.subscription_id, OLD.plan_code, OLD.plan_name, OLD.billing_interval,
      OLD.description, OLD.period_start, OLD.period_end, OLD.currency, OLD.subtotal_minor, OLD.tax_rate_bps, OLD.tax_minor,
      OLD.total_minor, OLD.seller, OLD.issued_at, OLD.due_at, OLD.created_by, OLD.plan_change_plan_id) THEN
    RAISE EXCEPTION 'invoice_immutable' USING errcode = '42501';
  END IF;
  IF OLD.status IN ('paid', 'void') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'invoice_state_final' USING errcode = '42501';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

-- Whether a tenant may buy a plan by itself, and why not. The ONE place the rule lives (used when a purchase starts and again when it is
-- paid, so a plan changed by a Platform Admin in between is never overridden). No grants: reachable only from the functions below.
--   expired, or trialing         -> yes
--   active on a Free plan        -> yes
--   active on any other plan     -> no  (paid_plan_active: plan changes between paid plans stay with the Platform Admin)
--   past due                     -> no  (past_due: pay the open invoice)
--   cancelled                    -> no  (canceled: the Platform Admin cancelled it)
CREATE FUNCTION public.billing_plan_change_state_internal(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s public.tenant_subscriptions%ROWTYPE;
  p public.plans%ROWTYPE;
  v_free boolean;
  v_allowed boolean;
  v_reason text;
BEGIN
  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id = p_tenant;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'no_subscription', 'isFree', false, 'status', NULL);
  END IF;
  SELECT * INTO p FROM public.plans WHERE id = s.plan_id;
  v_free := NOT p.is_unrestricted AND p.monthly_price_minor = 0 AND p.yearly_price_minor = 0;
  IF s.status = 'canceled' THEN v_allowed := false; v_reason := 'canceled';
  ELSIF s.status = 'past_due' THEN v_allowed := false; v_reason := 'past_due';
  ELSIF s.status IN ('expired', 'trialing') THEN v_allowed := true; v_reason := NULL;
  ELSIF s.status = 'active' AND v_free THEN v_allowed := true; v_reason := NULL;
  ELSE v_allowed := false; v_reason := 'paid_plan_active';
  END IF;
  RETURN jsonb_build_object('allowed', v_allowed, 'reason', v_reason, 'isFree', v_free, 'status', s.status);
END;
$$;
--> statement-breakpoint

-- What a member of the organization (or a Platform Admin) may see: can the Owner buy a plan, and is the current plan the Free one.
CREATE FUNCTION public.billing_plan_change_state(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  -- A member of the organization, or a Platform Admin looking at it (the admin's entitlements view shows whether the plan is the Free one).
  IF NOT (public.is_tenant_member(p_tenant) OR public.is_platform_admin()) THEN RAISE EXCEPTION 'not_found'; END IF;
  RETURN public.billing_plan_change_state_internal(p_tenant);
END;
$$;
--> statement-breakpoint

-- The Owner chooses a plan to buy: issues (or reuses) the open invoice for it. The amounts come from the plan and the billing settings, never
-- from the browser. Asking again for the same plan and period reuses the same invoice; choosing something else voids the earlier unpaid one.
CREATE FUNCTION public.billing_start_plan_change(p_tenant uuid, p_plan_code text, p_interval text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  s public.tenant_subscriptions%ROWTYPE;
  target public.plans%ROWTYPE;
  st public.billing_settings%ROWTYPE;
  v_state jsonb;
  v_name text;
  v_price bigint;
  v_tax bigint;
  v_end timestamptz;
  v_id uuid;
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING errcode = '28000'; END IF;
  IF p_interval IS NULL OR p_interval NOT IN ('monthly', 'yearly') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF NOT public.has_tenant_role(p_tenant, ARRAY['owner']) THEN RAISE EXCEPTION 'not_found'; END IF;

  -- One purchase decision per organization at a time.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text, 91));
  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  v_state := public.billing_plan_change_state_internal(p_tenant);
  IF NOT (v_state ->> 'allowed')::boolean THEN RAISE EXCEPTION 'plan_change_not_allowed'; END IF;

  -- Only what the public site shows can be bought: active and not an internal / grandfathered plan.
  SELECT * INTO target FROM public.plans p WHERE p.code = p_plan_code AND p.status = 'active' AND NOT p.is_unrestricted;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  v_price := CASE WHEN p_interval = 'yearly' THEN target.yearly_price_minor ELSE target.monthly_price_minor END;
  IF v_price <= 0 THEN
    -- A paid plan with no price for this period is not free for it; a free plan is not something to buy.
    IF target.monthly_price_minor > 0 OR target.yearly_price_minor > 0 THEN RAISE EXCEPTION 'interval_unavailable'; END IF;
    RAISE EXCEPTION 'nothing_to_bill';
  END IF;

  SELECT * INTO st FROM public.billing_settings;
  v_tax := round(v_price::numeric * st.tax_rate_bps / 10000)::bigint;

  SELECT i.id INTO v_id FROM public.billing_invoices i
   WHERE i.tenant_id = p_tenant AND i.status = 'open' AND i.plan_change_plan_id = target.id AND i.billing_interval = p_interval
     AND i.total_minor = v_price + v_tax AND i.currency = target.currency AND i.issued_at > now() - interval '12 hours'
   ORDER BY i.issued_at DESC LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;

  UPDATE public.billing_invoices SET status = 'void', voided_at = now(), void_reason = 'Replaced by a new plan choice'
   WHERE tenant_id = p_tenant AND status = 'open' AND plan_change_plan_id IS NOT NULL;

  SELECT t.name INTO v_name FROM public.tenants t WHERE t.id = p_tenant;
  v_end := now() + CASE WHEN p_interval = 'yearly' THEN interval '1 year' ELSE interval '1 month' END;
  INSERT INTO public.billing_invoices
    (number, tenant_id, tenant_name, subscription_id, plan_code, plan_name, billing_interval, description, period_start, period_end,
     currency, subtotal_minor, tax_rate_bps, tax_minor, total_minor, seller, due_at, created_by, plan_change_plan_id)
  VALUES
    (public.billing_next_invoice_number(), p_tenant, v_name, s.id, target.code, target.name, p_interval,
     target.name || ' plan, ' || p_interval || ' subscription', now(), v_end,
     target.currency, v_price, st.tax_rate_bps, v_tax, v_price + v_tax,
     jsonb_build_object('legalName', st.legal_name, 'address', st.address, 'gstin', st.gstin, 'taxLabel', st.tax_label),
     now() + make_interval(days => st.due_days), v_uid, target.id)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
--> statement-breakpoint

-- Settling an invoice: ordinary invoices extend the subscription as before. A plan-purchase invoice puts the tenant on the plan it bought,
-- active, from now, but only while the rule still allows it (an Owner who paid after a Platform Admin changed the plan keeps the admin's
-- choice, and the payment is flagged for refund instead).
CREATE OR REPLACE FUNCTION public.billing_settle_invoice(p_invoice uuid, p_payment uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  i public.billing_invoices%ROWTYPE;
BEGIN
  SELECT * INTO i FROM public.billing_invoices WHERE id = p_invoice FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF i.status <> 'open' THEN
    UPDATE public.billing_payments SET refund_required = true WHERE id = p_payment;
    RETURN false;
  END IF;
  UPDATE public.billing_invoices SET status = 'paid', paid_at = now() WHERE id = p_invoice;
  IF i.plan_change_plan_id IS NOT NULL THEN
    IF (public.billing_plan_change_state_internal(i.tenant_id) ->> 'allowed')::boolean
       AND EXISTS (SELECT 1 FROM public.plans p WHERE p.id = i.plan_change_plan_id AND p.status = 'active') THEN
      PERFORM public.apply_plan_to_tenant(i.tenant_id, i.plan_change_plan_id, i.billing_interval, false);
    ELSE
      UPDATE public.billing_payments SET refund_required = true WHERE id = p_payment;
    END IF;
    RETURN true;
  END IF;
  UPDATE public.tenant_subscriptions s SET
    status = 'active',
    trial_ends_at = NULL,
    current_period_start = CASE WHEN s.current_period_end IS NULL OR s.current_period_end < i.period_end THEN i.period_start ELSE s.current_period_start END,
    current_period_end = greatest(coalesce(s.current_period_end, i.period_end), i.period_end)
  WHERE s.tenant_id = i.tenant_id AND s.status <> 'canceled';
  RETURN true;
END;
$$;
--> statement-breakpoint

-- 4. The renewal job ignores plan-purchase invoices for overdue and expiry, and tidies the abandoned ones --------------------------------
CREATE OR REPLACE FUNCTION public.billing_process_renewals()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  st public.billing_settings%ROWTYPE;
  r record;
  v_issued integer := 0;
  v_past_due integer := 0;
  v_expired integer := 0;
BEGIN
  SELECT * INTO st FROM public.billing_settings;
  FOR r IN
    SELECT s.id, s.current_period_end
    FROM public.tenant_subscriptions s
    JOIN public.plans p ON p.id = s.plan_id
    JOIN public.tenants t ON t.id = s.tenant_id
    WHERE s.status IN ('active', 'trialing') AND NOT s.cancel_at_period_end AND s.current_period_end IS NOT NULL
      AND s.current_period_end <= now() + make_interval(days => st.renewal_notice_days)
      AND t.status = 'active'
      AND (CASE WHEN s.billing_interval = 'yearly' THEN p.yearly_price_minor ELSE p.monthly_price_minor END) > 0
      AND NOT EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id = s.tenant_id AND i.period_start = s.current_period_end AND i.status <> 'void')
  LOOP
    PERFORM public.billing_issue_invoice_internal(r.id, r.current_period_end, NULL);
    v_issued := v_issued + 1;
  END LOOP;

  -- A plan purchase nobody completed is not a debt: it is voided a day after it fell due, and until then it never makes a subscription
  -- past due or expired (a Free plan would otherwise lapse because its owner looked at a paid plan and left).
  UPDATE public.billing_invoices i SET status = 'void', voided_at = now(), void_reason = 'Purchase not completed'
   WHERE i.plan_change_plan_id IS NOT NULL AND i.status = 'open' AND i.due_at < now() - interval '1 day';

  WITH moved AS (
    UPDATE public.tenant_subscriptions s SET status = 'past_due'
    WHERE s.status = 'active'
      AND EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id = s.tenant_id AND i.status = 'open' AND i.due_at < now()
                  AND i.plan_change_plan_id IS NULL)
    RETURNING 1)
  SELECT count(*) INTO v_past_due FROM moved;

  WITH moved AS (
    UPDATE public.tenant_subscriptions s SET status = 'expired'
    WHERE s.status IN ('past_due', 'trialing')
      AND EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id = s.tenant_id AND i.status = 'open'
                  AND i.due_at < now() - make_interval(days => st.grace_days) AND i.plan_change_plan_id IS NULL)
    RETURNING 1)
  SELECT count(*) INTO v_expired FROM moved;

  RETURN jsonb_build_object('invoicesIssued', v_issued, 'markedPastDue', v_past_due, 'expired', v_expired);
END;
$$;
--> statement-breakpoint

-- Grants ----------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.billing_plan_change_state_internal(uuid) FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_plan_change_state(uuid) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_start_plan_change(uuid, text, text) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_plan_change_state(uuid) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_start_plan_change(uuid, text, text) TO authenticated;
