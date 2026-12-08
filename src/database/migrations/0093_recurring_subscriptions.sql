-- Automatic recurring billing through the Razorpay Subscriptions API (additive; nothing existing is removed or rewritten except the three
-- functions named below, which keep their signatures and grants).
--
--   billing_razorpay_plans          one Razorpay plan per (StoreForge plan, interval, GST-inclusive amount). Razorpay plans cannot be edited,
--                                   so a price or tax change makes a NEW row and a new Razorpay plan; old subscriptions keep their own.
--   billing_subscriptions           one row per Razorpay subscription a customer authorizes (a tenant can have several over time, never two
--                                   live ones). It exists BEFORE the tenant does (self-service sign-up), so tenant_id is NULL until provisioning.
--                                   tenant_id has no foreign key, like billing_invoices: billing history outlives the organization.
--   billing_subscription_charges    every captured subscription payment, once, by Razorpay payment id. It is the idempotency anchor and lets a
--                                   charge that arrives before the tenant exists (or out of order) be booked later.
--
-- Money rules stay in SQL, like the rest of billing: a charge extends a period only through billing_subscription_book_charge, only for a
-- payment the API has verified with Razorpay, and only once. Creating or authorizing a subscription never extends a period.

-- Tables -----------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "billing_razorpay_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"billing_interval" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"razorpay_plan_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_razorpay_plans_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT,
	CONSTRAINT "billing_razorpay_plans_interval_check" CHECK ("billing_interval" in ('monthly', 'yearly')),
	CONSTRAINT "billing_razorpay_plans_amount_check" CHECK ("amount_minor" > 0),
	CONSTRAINT "billing_razorpay_plans_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_razorpay_plans_key" ON "billing_razorpay_plans" USING btree ("plan_id", "billing_interval", "amount_minor", "currency");
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_razorpay_plans_razorpay_key" ON "billing_razorpay_plans" USING btree ("razorpay_plan_id");
--> statement-breakpoint
ALTER TABLE "billing_razorpay_plans" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

CREATE TABLE "billing_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"tenant_id" uuid,
	"signup_order_id" uuid,
	"replaces_id" uuid,
	"plan_id" uuid NOT NULL,
	"billing_interval" text NOT NULL,
	"currency" text NOT NULL,
	"subtotal_minor" bigint NOT NULL,
	"tax_rate_bps" integer NOT NULL,
	"tax_minor" bigint NOT NULL,
	"total_minor" bigint NOT NULL,
	"total_count" integer NOT NULL,
	"razorpay_plan_id" text,
	"razorpay_subscription_id" text,
	"razorpay_customer_id" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"is_trial" boolean DEFAULT false NOT NULL,
	"start_at" timestamp with time zone,
	"authenticated_at" timestamp with time zone,
	"activated_at" timestamp with time zone,
	"paid_count" integer DEFAULT 0 NOT NULL,
	"current_start" timestamp with time zone,
	"current_end" timestamp with time zone,
	"next_charge_at" timestamp with time zone,
	"cancel_requested_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"abandoned_at" timestamp with time zone,
	"last_event_at" timestamp with time zone,
	"failure_description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE,
	CONSTRAINT "billing_subscriptions_signup_order_id_fkey" FOREIGN KEY ("signup_order_id") REFERENCES "signup_orders"("id") ON DELETE SET NULL,
	CONSTRAINT "billing_subscriptions_replaces_id_fkey" FOREIGN KEY ("replaces_id") REFERENCES "billing_subscriptions"("id") ON DELETE SET NULL,
	CONSTRAINT "billing_subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT,
	CONSTRAINT "billing_subscriptions_status_check" CHECK ("status" in ('draft', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused', 'cancelled', 'completed', 'expired')),
	CONSTRAINT "billing_subscriptions_interval_check" CHECK ("billing_interval" in ('monthly', 'yearly')),
	CONSTRAINT "billing_subscriptions_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "billing_subscriptions_amounts_check" CHECK ("subtotal_minor" > 0 and "tax_minor" >= 0 and "total_minor" = "subtotal_minor" + "tax_minor" and "tax_rate_bps" between 0 and 10000),
	CONSTRAINT "billing_subscriptions_count_check" CHECK ("total_count" between 1 and 1200 and "paid_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_subscriptions_razorpay_key" ON "billing_subscriptions" USING btree ("razorpay_subscription_id") WHERE "razorpay_subscription_id" IS NOT NULL;
--> statement-breakpoint
-- At most one live subscription per organization and per sign-up purchase. A reauthorization (replaces_id) is the one allowed overlap:
-- the successor is scheduled to start where the original ends, and only one successor may exist.
CREATE UNIQUE INDEX "billing_subscriptions_live_tenant_key" ON "billing_subscriptions" USING btree ("tenant_id")
  WHERE "tenant_id" IS NOT NULL AND "abandoned_at" IS NULL AND "replaces_id" IS NULL AND "status" IN ('draft', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused');
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_subscriptions_live_signup_key" ON "billing_subscriptions" USING btree ("signup_order_id")
  WHERE "signup_order_id" IS NOT NULL AND "abandoned_at" IS NULL AND "status" IN ('draft', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused');
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_subscriptions_live_successor_key" ON "billing_subscriptions" USING btree ("replaces_id")
  WHERE "replaces_id" IS NOT NULL AND "abandoned_at" IS NULL AND "status" IN ('draft', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused');
--> statement-breakpoint
CREATE INDEX "billing_subscriptions_tenant_idx" ON "billing_subscriptions" USING btree ("tenant_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX "billing_subscriptions_user_idx" ON "billing_subscriptions" USING btree ("user_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX "billing_subscriptions_status_idx" ON "billing_subscriptions" USING btree ("status", "next_charge_at");
--> statement-breakpoint
CREATE TRIGGER billing_subscriptions_set_updated_at BEFORE UPDATE ON public.billing_subscriptions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

CREATE TABLE "billing_subscription_charges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscription_id" uuid NOT NULL,
	"razorpay_payment_id" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"method" text,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"paid_at" timestamp with time zone NOT NULL,
	"invoice_id" uuid,
	"booked_at" timestamp with time zone,
	"refund_required" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_subscription_charges_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "billing_subscriptions"("id") ON DELETE CASCADE,
	CONSTRAINT "billing_subscription_charges_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "billing_invoices"("id") ON DELETE SET NULL,
	CONSTRAINT "billing_subscription_charges_amount_check" CHECK ("amount_minor" > 0),
	CONSTRAINT "billing_subscription_charges_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_subscription_charges_payment_key" ON "billing_subscription_charges" USING btree ("razorpay_payment_id");
--> statement-breakpoint
CREATE INDEX "billing_subscription_charges_subscription_idx" ON "billing_subscription_charges" USING btree ("subscription_id", "paid_at");
--> statement-breakpoint
CREATE INDEX "billing_subscription_charges_unbooked_idx" ON "billing_subscription_charges" USING btree ("subscription_id") WHERE "booked_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "billing_subscription_charges" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- The sign-up purchase remembers the Razorpay subscription it is paid by; payments remember it too, for history.
ALTER TABLE "signup_orders" ADD COLUMN "razorpay_subscription_id" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "signup_orders_razorpay_subscription_key" ON "signup_orders" USING btree ("razorpay_subscription_id") WHERE "razorpay_subscription_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "billing_payments" ADD COLUMN "razorpay_subscription_id" text;
--> statement-breakpoint
CREATE INDEX "billing_payments_subscription_idx" ON "billing_payments" USING btree ("razorpay_subscription_id") WHERE "razorpay_subscription_id" IS NOT NULL;
--> statement-breakpoint

-- Access: nothing here is written by the API directly. A customer reads only its own; billing staff read all. -----------------------------
REVOKE ALL ON public.billing_razorpay_plans FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON public.billing_subscriptions FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON public.billing_subscription_charges FROM public, anon, authenticated;
--> statement-breakpoint
GRANT SELECT ON public.billing_razorpay_plans TO authenticated;
--> statement-breakpoint
GRANT SELECT ON public.billing_subscriptions TO authenticated;
--> statement-breakpoint
GRANT SELECT ON public.billing_subscription_charges TO authenticated;
--> statement-breakpoint
CREATE POLICY billing_razorpay_plans_read ON public.billing_razorpay_plans FOR SELECT TO authenticated
  USING (public.platform_role_in(ARRAY['super_admin', 'admin', 'billing_admin']));
--> statement-breakpoint
CREATE POLICY billing_subscriptions_read ON public.billing_subscriptions FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (tenant_id IS NOT NULL AND public.has_tenant_role(tenant_id, ARRAY['owner']))
    OR public.platform_role_in(ARRAY['super_admin', 'admin', 'billing_admin'])
  );
--> statement-breakpoint
CREATE POLICY billing_subscription_charges_read ON public.billing_subscription_charges FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.billing_subscriptions b WHERE b.id = subscription_id));
--> statement-breakpoint

-- Helpers (no grants: only other functions call them) ---------------------------------------------------------------------------------------
CREATE FUNCTION public.billing_server_only()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The application with no signed-in user (the webhook, the scheduler, a server-side confirmation). Never REST, never a customer.
  IF session_user = 'authenticator' OR (SELECT auth.uid()) IS NOT NULL THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
END;
$$;
--> statement-breakpoint

CREATE FUNCTION public.billing_epoch(p jsonb, k text)
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN jsonb_typeof(p -> k) = 'number' THEN to_timestamp((p ->> k)::double precision) ELSE NULL END;
$$;
--> statement-breakpoint

-- Prices a plan for one period, GST included: Razorpay charges ONE fixed amount, so the amount is the price plus tax at today's rate. The rate
-- is saved with the subscription and every invoice it produces splits the amount with THAT rate, whatever the rate becomes later.
CREATE FUNCTION public.billing_subscription_quote(p_plan uuid, p_interval text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_plan public.plans%ROWTYPE;
  st public.billing_settings%ROWTYPE;
  v_price bigint;
  v_tax bigint;
BEGIN
  SELECT * INTO v_plan FROM public.plans WHERE id = p_plan;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  SELECT * INTO st FROM public.billing_settings;
  v_price := CASE WHEN p_interval = 'yearly' THEN v_plan.yearly_price_minor ELSE v_plan.monthly_price_minor END;
  IF v_price <= 0 THEN
    IF v_plan.monthly_price_minor > 0 OR v_plan.yearly_price_minor > 0 THEN RAISE EXCEPTION 'interval_unavailable'; END IF;
    RAISE EXCEPTION 'nothing_to_bill';
  END IF;
  v_tax := round(v_price::numeric * st.tax_rate_bps / 10000)::bigint;
  RETURN jsonb_build_object('currency', v_plan.currency, 'subtotalMinor', v_price, 'taxRateBps', st.tax_rate_bps, 'taxMinor', v_tax,
    'totalMinor', v_price + v_tax, 'trialDays', v_plan.trial_days);
END;
$$;
--> statement-breakpoint

-- What the API needs to create (or reuse) the Razorpay side of a draft row.
CREATE FUNCTION public.billing_subscription_summary(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b public.billing_subscriptions%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  v_rzp text;
BEGIN
  SELECT * INTO b FROM public.billing_subscriptions WHERE id = p_id;
  SELECT * INTO v_plan FROM public.plans WHERE id = b.plan_id;
  SELECT r.razorpay_plan_id INTO v_rzp FROM public.billing_razorpay_plans r
   WHERE r.plan_id = b.plan_id AND r.billing_interval = b.billing_interval AND r.amount_minor = b.total_minor AND r.currency = b.currency;
  RETURN jsonb_build_object(
    'id', b.id, 'planId', b.plan_id, 'planCode', v_plan.code, 'planName', v_plan.name, 'billingInterval', b.billing_interval,
    'currency', b.currency, 'subtotalMinor', b.subtotal_minor, 'taxRateBps', b.tax_rate_bps, 'taxMinor', b.tax_minor,
    'totalMinor', b.total_minor, 'totalCount', b.total_count, 'isTrial', b.is_trial,
    'startAt', CASE WHEN b.start_at IS NULL THEN NULL ELSE extract(epoch FROM b.start_at)::bigint END,
    'razorpayPlanId', coalesce(b.razorpay_plan_id, v_rzp), 'razorpaySubscriptionId', b.razorpay_subscription_id, 'status', b.status);
END;
$$;
--> statement-breakpoint

-- Booking a verified charge ---------------------------------------------------------------------------------------------------------------------
-- Turns one captured subscription payment into a paid invoice, a payment and a longer period, once. A charge that has nowhere to go yet (the
-- tenant is not created) stays unbooked and is booked by billing_subscription_book_pending at provisioning.
CREATE FUNCTION public.billing_subscription_book_charge(p_charge uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c public.billing_subscription_charges%ROWTYPE;
  b public.billing_subscriptions%ROWTYPE;
  s public.tenant_subscriptions%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  st public.billing_settings%ROWTYPE;
  v_name text;
  v_start timestamptz;
  v_end timestamptz;
  v_invoice uuid;
  v_payment uuid;
BEGIN
  SELECT * INTO c FROM public.billing_subscription_charges WHERE id = p_charge FOR UPDATE;
  IF NOT FOUND OR c.booked_at IS NOT NULL THEN RETURN; END IF;
  SELECT * INTO b FROM public.billing_subscriptions WHERE id = c.subscription_id;
  IF b.tenant_id IS NULL THEN RETURN; END IF;

  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id = b.tenant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT * INTO v_plan FROM public.plans WHERE id = b.plan_id;
  SELECT * INTO st FROM public.billing_settings;
  SELECT t.name INTO v_name FROM public.tenants t WHERE t.id = b.tenant_id;

  v_start := coalesce(c.period_start, c.paid_at);
  v_end := coalesce(c.period_end, v_start + CASE WHEN b.billing_interval = 'yearly' THEN interval '1 year' ELSE interval '1 month' END);
  IF v_end <= v_start THEN v_end := v_start + CASE WHEN b.billing_interval = 'yearly' THEN interval '1 year' ELSE interval '1 month' END; END IF;

  -- The same period already paid (by hand, say): this money is a duplicate and has to be refunded. Microsecond differences between our
  -- period start and Razorpay's whole-second one are why the match is "within a day".
  IF EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id = b.tenant_id AND i.status = 'paid' AND i.plan_change_plan_id IS NULL
               AND i.period_start BETWEEN v_start - interval '1 day' AND v_start + interval '1 day') THEN
    UPDATE public.billing_subscription_charges SET booked_at = now(), refund_required = true WHERE id = c.id;
    RETURN;
  END IF;

  -- An open manual invoice for the period this payment covers is replaced by it, not left to be paid again.
  UPDATE public.billing_invoices SET status = 'void', voided_at = now(), void_reason = 'Replaced by automatic payment'
   WHERE tenant_id = b.tenant_id AND status = 'open' AND plan_change_plan_id IS NULL
     AND period_start BETWEEN v_start - interval '1 day' AND v_start + interval '1 day';

  -- The tenant is on another plan than the one this subscription was bought for: only the purchase rules may move it, otherwise the money is
  -- kept and flagged, never silently applied to the wrong plan.
  IF s.plan_id <> b.plan_id THEN
    IF b.replaces_id IS NULL
       AND (public.billing_plan_change_state_internal(b.tenant_id) ->> 'allowed')::boolean
       AND v_plan.status = 'active' THEN
      PERFORM public.apply_plan_to_tenant(b.tenant_id, b.plan_id, b.billing_interval, false);
    ELSE
      UPDATE public.billing_subscription_charges SET booked_at = now(), refund_required = true WHERE id = c.id;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.billing_invoices
    (number, tenant_id, tenant_name, subscription_id, plan_code, plan_name, billing_interval, description, period_start, period_end,
     currency, subtotal_minor, tax_rate_bps, tax_minor, total_minor, seller, status, paid_at, due_at, created_by)
  VALUES
    (public.billing_next_invoice_number(), b.tenant_id, v_name, s.id, v_plan.code, v_plan.name, b.billing_interval,
     v_plan.name || ' plan, ' || b.billing_interval || ' subscription (automatic renewal)', v_start, v_end,
     b.currency, b.subtotal_minor, b.tax_rate_bps, b.tax_minor, b.total_minor,
     jsonb_build_object('legalName', st.legal_name, 'address', st.address, 'gstin', st.gstin, 'taxLabel', st.tax_label),
     'paid', c.paid_at, c.paid_at, NULL)
  RETURNING id INTO v_invoice;

  INSERT INTO public.billing_payments
    (invoice_id, tenant_id, provider, status, amount_minor, currency, razorpay_payment_id, razorpay_subscription_id, method, captured_at)
  VALUES
    (v_invoice, b.tenant_id, 'razorpay', 'succeeded', c.amount_minor, c.currency, c.razorpay_payment_id, b.razorpay_subscription_id, c.method, c.paid_at)
  RETURNING id INTO v_payment;

  UPDATE public.tenant_subscriptions t SET
    status = 'active',
    trial_ends_at = NULL,
    billing_interval = b.billing_interval,
    current_period_start = CASE WHEN t.current_period_end IS NULL OR t.current_period_end < v_end THEN v_start ELSE t.current_period_start END,
    current_period_end = greatest(coalesce(t.current_period_end, v_end), v_end)
  WHERE t.tenant_id = b.tenant_id AND t.status <> 'canceled';

  UPDATE public.billing_subscription_charges SET booked_at = now(), invoice_id = v_invoice WHERE id = c.id;
END;
$$;
--> statement-breakpoint

CREATE FUNCTION public.billing_subscription_book_pending(p_subscription uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT c.id FROM public.billing_subscription_charges c
            WHERE c.subscription_id = p_subscription AND c.booked_at IS NULL ORDER BY c.paid_at, c.created_at
  LOOP
    PERFORM public.billing_subscription_book_charge(r.id);
  END LOOP;
END;
$$;
--> statement-breakpoint

-- Starting a subscription -----------------------------------------------------------------------------------------------------------------------
-- An existing organization's Owner opts in to automatic renewal (or buys a plan that way). The amount comes from the plan and the billing
-- settings, never from the browser. The first regular charge is scheduled for the end of the period already paid, so nothing is charged twice;
-- when that moment has passed, no start date is sent and Razorpay charges as soon as the customer authorizes.
CREATE FUNCTION public.billing_subscription_begin(p_tenant uuid, p_plan_code text, p_interval text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  s public.tenant_subscriptions%ROWTYPE;
  target public.plans%ROWTYPE;
  v_old public.billing_subscriptions%ROWTYPE;
  v_row public.billing_subscriptions%ROWTYPE;
  v_q jsonb;
  v_state jsonb;
  v_start timestamptz;
  v_replaces uuid;
  v_count integer := CASE WHEN p_interval = 'yearly' THEN 10 ELSE 120 END;
  -- Cycles left at which the Owner may reauthorize (a new subscription scheduled after the last one).
  v_limit integer;
  v_stale text[] := ARRAY[]::text[];
  r record;
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING errcode = '28000'; END IF;
  IF p_interval IS NULL OR p_interval NOT IN ('monthly', 'yearly') THEN RAISE EXCEPTION 'invalid_input'; END IF;
  IF NOT public.has_tenant_role(p_tenant, ARRAY['owner']) THEN RAISE EXCEPTION 'not_found'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text, 93));
  SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  SELECT * INTO target FROM public.plans p WHERE p.code = p_plan_code AND p.status = 'active' AND NOT p.is_unrestricted;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  v_q := public.billing_subscription_quote(target.id, p_interval);

  -- Allowed: renewing the plan the organization is on (it keeps what it paid for), or whatever the one-time purchase rule allows.
  v_state := public.billing_plan_change_state_internal(p_tenant);
  IF NOT ((s.plan_id = target.id AND s.status IN ('active', 'trialing', 'past_due', 'expired')) OR (v_state ->> 'allowed')::boolean) THEN
    RAISE EXCEPTION 'plan_change_not_allowed';
  END IF;

  -- A live automatic subscription already exists: only a reauthorization (the cycle limit is near) may start another, scheduled after it.
  SELECT * INTO v_old FROM public.billing_subscriptions b
   WHERE b.tenant_id = p_tenant AND b.abandoned_at IS NULL AND b.replaces_id IS NULL
     AND b.status IN ('authenticated', 'active', 'pending', 'halted', 'paused') FOR UPDATE;
  IF FOUND THEN
    v_limit := CASE WHEN v_old.billing_interval = 'yearly' THEN 1 ELSE 6 END;
    IF v_old.status = 'halted' THEN
      -- A halted subscription is replaced by a fresh authorization (the customer may also fix the card at Razorpay instead).
      UPDATE public.billing_subscriptions SET abandoned_at = now() WHERE id = v_old.id;
      IF v_old.razorpay_subscription_id IS NOT NULL THEN v_stale := v_stale || v_old.razorpay_subscription_id; END IF;
    ELSIF v_old.total_count - v_old.paid_count <= v_limit
          AND NOT EXISTS (SELECT 1 FROM public.billing_subscriptions n WHERE n.replaces_id = v_old.id AND n.abandoned_at IS NULL
                           AND n.status IN ('draft', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused')) THEN
      -- The successor starts after the LAST cycle the original still has to charge, so the two never charge for the same period.
      v_replaces := v_old.id;
      v_start := coalesce(v_old.next_charge_at, v_old.current_end)
        + CASE WHEN v_old.billing_interval = 'yearly' THEN make_interval(years => v_old.total_count - v_old.paid_count)
               ELSE make_interval(months => v_old.total_count - v_old.paid_count) END;
    ELSE
      RAISE EXCEPTION 'already_automatic';
    END IF;
  END IF;

  IF v_replaces IS NULL AND s.plan_id = target.id AND s.status IN ('active', 'trialing') THEN v_start := s.current_period_end; END IF;
  IF v_start IS NOT NULL AND v_start <= now() + interval '1 hour' THEN v_start := NULL; END IF;

  -- The same choice asked again reuses its draft; a different one replaces it (the old Razorpay subscription is cancelled by the API).
  SELECT * INTO v_row FROM public.billing_subscriptions b
   WHERE b.tenant_id = p_tenant AND b.status IN ('draft', 'created') AND b.abandoned_at IS NULL
     AND b.plan_id = target.id AND b.billing_interval = p_interval AND b.total_minor = (v_q ->> 'totalMinor')::bigint
     AND b.currency = v_q ->> 'currency' AND b.start_at IS NOT DISTINCT FROM v_start AND b.replaces_id IS NOT DISTINCT FROM v_replaces
     AND b.created_at > now() - interval '12 hours';
  IF NOT FOUND THEN
    FOR r IN WITH gone AS (
               UPDATE public.billing_subscriptions SET abandoned_at = now()
                WHERE tenant_id = p_tenant AND status IN ('draft', 'created') AND abandoned_at IS NULL
                RETURNING razorpay_subscription_id)
             SELECT razorpay_subscription_id FROM gone LOOP
      IF r.razorpay_subscription_id IS NOT NULL THEN v_stale := v_stale || r.razorpay_subscription_id; END IF;
    END LOOP;
    INSERT INTO public.billing_subscriptions
      (user_id, tenant_id, replaces_id, plan_id, billing_interval, currency, subtotal_minor, tax_rate_bps, tax_minor, total_minor, total_count, start_at)
    VALUES
      (v_uid, p_tenant, v_replaces, target.id, p_interval, v_q ->> 'currency', (v_q ->> 'subtotalMinor')::bigint, (v_q ->> 'taxRateBps')::integer,
       (v_q ->> 'taxMinor')::bigint, (v_q ->> 'totalMinor')::bigint, v_count, v_start)
    RETURNING * INTO v_row;
  END IF;
  RETURN public.billing_subscription_summary(v_row.id) || jsonb_build_object('cancelStale', to_jsonb(v_stale));
END;
$$;
--> statement-breakpoint

-- A visitor who has not made a store yet buys a plan with a subscription: the row hangs from their sign-up purchase. With trial days, the first
-- regular charge starts when the trial ends; only a small refundable authorization is taken before that.
CREATE FUNCTION public.signup_subscription_begin(p_signup uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  o public.signup_orders%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  v_row public.billing_subscriptions%ROWTYPE;
  v_start timestamptz;
  v_stale text[] := ARRAY[]::text[];
  r record;
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING errcode = '28000'; END IF;
  SELECT * INTO o FROM public.signup_orders WHERE id = p_signup AND user_id = v_uid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF o.status <> 'created' OR o.total_minor <= 0 THEN RAISE EXCEPTION 'order_not_open'; END IF;
  SELECT * INTO v_plan FROM public.plans WHERE id = o.plan_id;
  v_start := CASE WHEN v_plan.trial_days > 0 THEN now() + make_interval(days => v_plan.trial_days) ELSE NULL END;

  SELECT * INTO v_row FROM public.billing_subscriptions b
   WHERE b.signup_order_id = o.id AND b.abandoned_at IS NULL AND b.status IN ('draft', 'created')
     AND b.created_at > now() - interval '12 hours' AND (b.start_at IS NULL OR b.start_at > now() + interval '1 hour')
     AND b.is_trial = (v_start IS NOT NULL) AND b.total_minor = o.total_minor;
  IF NOT FOUND THEN
    FOR r IN WITH gone AS (
               UPDATE public.billing_subscriptions SET abandoned_at = now()
                WHERE signup_order_id = o.id AND status IN ('draft', 'created') AND abandoned_at IS NULL
                RETURNING razorpay_subscription_id)
             SELECT razorpay_subscription_id FROM gone LOOP
      IF r.razorpay_subscription_id IS NOT NULL THEN v_stale := v_stale || r.razorpay_subscription_id; END IF;
    END LOOP;
    INSERT INTO public.billing_subscriptions
      (user_id, signup_order_id, plan_id, billing_interval, currency, subtotal_minor, tax_rate_bps, tax_minor, total_minor, total_count, is_trial, start_at)
    VALUES
      (v_uid, o.id, o.plan_id, o.billing_interval, o.currency, o.subtotal_minor, o.tax_rate_bps, o.tax_minor, o.total_minor,
       CASE WHEN o.billing_interval = 'yearly' THEN 10 ELSE 120 END, v_start IS NOT NULL, v_start)
    RETURNING * INTO v_row;
  END IF;
  RETURN public.billing_subscription_summary(v_row.id) || jsonb_build_object('cancelStale', to_jsonb(v_stale));
END;
$$;
--> statement-breakpoint

-- The API created the Razorpay plan: remember it (first writer wins; the winner's id is returned). Application only.
CREATE FUNCTION public.billing_subscription_plan_attach(p_plan uuid, p_interval text, p_amount bigint, p_currency text, p_razorpay_plan_id text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id text;
BEGIN
  PERFORM public.billing_server_only();
  INSERT INTO public.billing_razorpay_plans (plan_id, billing_interval, amount_minor, currency, razorpay_plan_id)
  VALUES (p_plan, p_interval, p_amount, p_currency, left(p_razorpay_plan_id, 100))
  ON CONFLICT (plan_id, billing_interval, amount_minor, currency) DO NOTHING;
  SELECT r.razorpay_plan_id INTO v_id FROM public.billing_razorpay_plans r
   WHERE r.plan_id = p_plan AND r.billing_interval = p_interval AND r.amount_minor = p_amount AND r.currency = p_currency;
  RETURN v_id;
END;
$$;
--> statement-breakpoint

-- The API created the Razorpay subscription: record it on the draft. If another request got there first, that one stays. Application only.
CREATE FUNCTION public.billing_subscription_attach(p_id uuid, p_razorpay_plan_id text, p_razorpay_subscription_id text, p_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b public.billing_subscriptions%ROWTYPE;
BEGIN
  PERFORM public.billing_server_only();
  SELECT * INTO b FROM public.billing_subscriptions WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF b.razorpay_subscription_id IS NULL AND b.abandoned_at IS NULL AND b.status = 'draft' THEN
    UPDATE public.billing_subscriptions SET razorpay_plan_id = left(p_razorpay_plan_id, 100),
      razorpay_subscription_id = left(p_razorpay_subscription_id, 100), status = 'created' WHERE id = b.id;
    IF b.signup_order_id IS NOT NULL THEN
      UPDATE public.signup_orders SET razorpay_subscription_id = left(p_razorpay_subscription_id, 100) WHERE id = b.signup_order_id;
    END IF;
  END IF;
  RETURN public.billing_subscription_summary(p_id);
END;
$$;
--> statement-breakpoint

-- Applying what Razorpay reports ---------------------------------------------------------------------------------------------------------------
-- The CALLER (application only) has already authenticated the event (webhook signature, or the signed checkout result plus a lookup at
-- Razorpay) and, for a charge, confirmed the payment with Razorpay. Safe to run any number of times and in any order:
--   * the status follows the newest event only (an older event never moves it back), and a finished subscription never restarts;
--   * a charge is recorded once by its payment id, and a charge is a fact whatever order the events arrive in;
--   * authorization or activation never extends a period: only a booked charge does.
CREATE FUNCTION public.billing_subscription_apply_event(p_type text, p_event_at timestamptz, p_sub jsonb, p_payment jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b public.billing_subscriptions%ROWTYPE;
  s public.tenant_subscriptions%ROWTYPE;
  v_rzp text := p_sub ->> 'id';
  v_note text := p_sub #>> '{notes,storeforgeSubscriptionId}';
  v_status text := p_sub ->> 'status';
  v_ordered boolean;
  v_final boolean;
  v_old_status text;
  v_paid integer := CASE WHEN jsonb_typeof(p_sub -> 'paid_count') = 'number' THEN (p_sub ->> 'paid_count')::integer ELSE NULL END;
  v_charge uuid;
  v_new_charge boolean := false;
BEGIN
  PERFORM public.billing_server_only();
  IF v_rzp IS NULL THEN RETURN jsonb_build_object('result', 'invalid_event'); END IF;

  SELECT * INTO b FROM public.billing_subscriptions WHERE razorpay_subscription_id = v_rzp FOR UPDATE;
  IF NOT FOUND THEN
    -- The event beat our own record of the subscription (the draft is attached just after Razorpay creates it): find it by the id we put in
    -- the subscription's notes. Anything else is not ours.
    IF v_note ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT * INTO b FROM public.billing_subscriptions WHERE id = v_note::uuid AND razorpay_subscription_id IS NULL FOR UPDATE;
      IF FOUND THEN
        UPDATE public.billing_subscriptions SET razorpay_subscription_id = left(v_rzp, 100), razorpay_plan_id = coalesce(razorpay_plan_id, left(p_sub ->> 'plan_id', 100))
         WHERE id = b.id RETURNING * INTO b;
        IF b.signup_order_id IS NOT NULL THEN
          UPDATE public.signup_orders SET razorpay_subscription_id = left(v_rzp, 100) WHERE id = b.signup_order_id;
        END IF;
      END IF;
    END IF;
    IF b.id IS NULL THEN RETURN jsonb_build_object('result', 'unknown_subscription'); END IF;
  END IF;

  v_old_status := b.status;
  v_ordered := b.last_event_at IS NULL OR p_event_at >= b.last_event_at;
  v_final := b.status IN ('cancelled', 'completed', 'expired');

  -- Counters and dates only ever move forward; the latest event's view of the cycle wins.
  UPDATE public.billing_subscriptions SET
    razorpay_customer_id = coalesce(razorpay_customer_id, left(p_sub ->> 'customer_id', 100)),
    paid_count = greatest(paid_count, coalesce(v_paid, 0)),
    current_start = CASE WHEN v_ordered THEN coalesce(public.billing_epoch(p_sub, 'current_start'), current_start) ELSE current_start END,
    current_end = CASE WHEN v_ordered THEN coalesce(public.billing_epoch(p_sub, 'current_end'), current_end) ELSE current_end END,
    next_charge_at = CASE WHEN v_ordered THEN public.billing_epoch(p_sub, 'charge_at') ELSE next_charge_at END
  WHERE id = b.id;

  IF v_ordered AND NOT v_final AND v_status IN ('created', 'authenticated', 'active', 'pending', 'halted', 'paused', 'cancelled', 'completed', 'expired') THEN
    UPDATE public.billing_subscriptions SET
      status = CASE WHEN v_status = 'created' AND status <> 'draft' THEN status ELSE v_status END,
      authenticated_at = CASE WHEN v_status = 'authenticated' THEN coalesce(authenticated_at, now()) ELSE authenticated_at END,
      activated_at = CASE WHEN v_status = 'active' THEN coalesce(activated_at, now()) ELSE activated_at END,
      cancelled_at = CASE WHEN v_status = 'cancelled' THEN coalesce(cancelled_at, now()) ELSE cancelled_at END,
      failure_description = CASE WHEN v_status IN ('pending', 'halted') THEN left(coalesce(p_payment ->> 'error_description', 'The last payment did not go through.'), 300)
                                 WHEN v_status = 'active' THEN NULL ELSE failure_description END,
      last_event_at = greatest(coalesce(last_event_at, p_event_at), p_event_at)
    WHERE id = b.id
    RETURNING * INTO b;
  ELSIF v_ordered THEN
    UPDATE public.billing_subscriptions SET last_event_at = greatest(coalesce(last_event_at, p_event_at), p_event_at) WHERE id = b.id RETURNING * INTO b;
  ELSE
    SELECT * INTO b FROM public.billing_subscriptions WHERE id = b.id;
  END IF;

  -- A captured charge: a fact, recorded once, whatever the order of events.
  IF p_type = 'subscription.charged' AND p_payment IS NOT NULL AND p_payment ->> 'status' = 'captured' THEN
    IF (p_payment ->> 'amount')::bigint IS DISTINCT FROM b.total_minor OR p_payment ->> 'currency' IS DISTINCT FROM b.currency THEN
      RAISE EXCEPTION 'amount_mismatch';
    END IF;
    INSERT INTO public.billing_subscription_charges (subscription_id, razorpay_payment_id, amount_minor, currency, method, period_start, period_end, paid_at)
    VALUES (b.id, left(p_payment ->> 'id', 100), (p_payment ->> 'amount')::bigint, p_payment ->> 'currency', left(p_payment ->> 'method', 40),
            public.billing_epoch(p_sub, 'current_start'), public.billing_epoch(p_sub, 'current_end'),
            coalesce(public.billing_epoch(p_payment, 'created_at'), p_event_at))
    ON CONFLICT (razorpay_payment_id) DO NOTHING
    RETURNING id INTO v_charge;
    v_new_charge := v_charge IS NOT NULL;
  END IF;

  -- The sign-up purchase is ready for its store once the authorization is verified: authenticated for a trial (no charge is due yet),
  -- active otherwise (the first charge went through). Never on the browser's word.
  IF b.signup_order_id IS NOT NULL AND (b.status = 'active' OR (b.status = 'authenticated' AND b.is_trial)) THEN
    UPDATE public.signup_orders SET status = 'paid', paid_at = now(), last_failure_code = NULL, last_failure_description = NULL
     WHERE id = b.signup_order_id AND status = 'created';
  END IF;

  IF b.tenant_id IS NOT NULL THEN
    PERFORM public.billing_subscription_book_pending(b.id);
    SELECT * INTO s FROM public.tenant_subscriptions WHERE tenant_id = b.tenant_id FOR UPDATE;

    IF b.status IN ('pending', 'halted') AND v_old_status IS DISTINCT FROM b.status AND FOUND THEN
      -- Razorpay is retrying (pending) or has given up (halted): the existing past-due and grace rules take over.
      UPDATE public.tenant_subscriptions SET status = 'past_due' WHERE tenant_id = b.tenant_id AND status = 'active' AND plan_id = b.plan_id;
      IF b.status = 'halted' AND s.current_period_end IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.billing_invoices i WHERE i.tenant_id = b.tenant_id AND i.period_start = s.current_period_end AND i.status <> 'void')
         AND (SELECT CASE WHEN s.billing_interval = 'yearly' THEN p.yearly_price_minor ELSE p.monthly_price_minor END FROM public.plans p WHERE p.id = s.plan_id) > 0 THEN
        -- Automatic collection stopped: the customer can still pay by hand, and the usual due date and grace period now run.
        PERFORM public.billing_issue_invoice_internal(s.id, s.current_period_end, NULL);
      END IF;
    ELSIF b.status = 'cancelled' AND v_old_status IS DISTINCT FROM 'cancelled' AND FOUND
          AND NOT EXISTS (SELECT 1 FROM public.billing_subscriptions n WHERE n.replaces_id = b.id AND n.abandoned_at IS NULL
                           AND n.status IN ('authenticated', 'active', 'pending', 'paused')) THEN
      -- Cancelled (by the Owner, or at the bank): what was paid for runs to the end of the period, then access ends.
      UPDATE public.tenant_subscriptions SET cancel_at_period_end = true, canceled_at = coalesce(canceled_at, now())
       WHERE tenant_id = b.tenant_id AND status <> 'canceled';
    END IF;
  END IF;

  RETURN jsonb_build_object('result', 'applied', 'subscriptionId', b.id, 'status', b.status, 'charge', CASE WHEN v_new_charge THEN 'recorded' ELSE 'none' END);
END;
$$;
--> statement-breakpoint

-- Reading and cancelling -------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.billing_subscription_current(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b public.billing_subscriptions%ROWTYPE;
  v_remaining integer;
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF NOT (public.has_tenant_role(p_tenant, ARRAY['owner']) OR public.is_platform_admin()) THEN RAISE EXCEPTION 'not_found'; END IF;
  -- The one that is charging now (the oldest live one), else the latest that was not abandoned.
  SELECT * INTO b FROM public.billing_subscriptions x
   WHERE x.tenant_id = p_tenant AND x.abandoned_at IS NULL AND x.status IN ('authenticated', 'active', 'pending', 'halted', 'paused')
   ORDER BY x.created_at ASC LIMIT 1;
  IF NOT FOUND THEN
    SELECT * INTO b FROM public.billing_subscriptions x WHERE x.tenant_id = p_tenant AND x.abandoned_at IS NULL ORDER BY x.created_at DESC LIMIT 1;
    IF NOT FOUND THEN RETURN jsonb_build_object('exists', false); END IF;
  END IF;
  v_remaining := greatest(b.total_count - b.paid_count, 0);
  RETURN public.billing_subscription_summary(b.id) || jsonb_build_object(
    'exists', true, 'paidCount', b.paid_count, 'remainingCount', v_remaining,
    'reauthorizeDue', b.status IN ('active', 'authenticated', 'pending') AND v_remaining <= CASE WHEN b.billing_interval = 'yearly' THEN 1 ELSE 6 END
      AND NOT EXISTS (SELECT 1 FROM public.billing_subscriptions n WHERE n.replaces_id = b.id AND n.abandoned_at IS NULL
                       AND n.status IN ('draft', 'created', 'authenticated', 'active', 'pending', 'paused')),
    'currentStart', b.current_start, 'currentEnd', b.current_end, 'nextChargeAt', b.next_charge_at,
    'cancelRequestedAt', b.cancel_requested_at, 'cancelledAt', b.cancelled_at, 'failureDescription', b.failure_description,
    'authenticatedAt', b.authenticated_at, 'activatedAt', b.activated_at);
END;
$$;
--> statement-breakpoint

-- The Owner asked to cancel and Razorpay has accepted it (cancel at the end of the cycle): remember it, stop manual invoicing, keep access
-- until the period that was paid for ends. Asking twice changes nothing.
CREATE FUNCTION public.billing_subscription_mark_cancel(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b public.billing_subscriptions%ROWTYPE;
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF (SELECT auth.uid()) IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING errcode = '28000'; END IF;
  IF NOT public.has_tenant_role(p_tenant, ARRAY['owner']) THEN RAISE EXCEPTION 'not_found'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text, 93));
  UPDATE public.billing_subscriptions SET cancel_requested_at = coalesce(cancel_requested_at, now())
   WHERE tenant_id = p_tenant AND abandoned_at IS NULL AND status IN ('authenticated', 'active', 'pending', 'halted', 'paused');
  IF NOT FOUND THEN RAISE EXCEPTION 'no_automatic_subscription'; END IF;
  UPDATE public.tenant_subscriptions SET cancel_at_period_end = true, canceled_at = coalesce(canceled_at, now())
   WHERE tenant_id = p_tenant AND status <> 'canceled';
  SELECT * INTO b FROM public.billing_subscriptions WHERE tenant_id = p_tenant AND abandoned_at IS NULL AND cancel_requested_at IS NOT NULL
   ORDER BY created_at ASC LIMIT 1;
  RETURN jsonb_build_object('subscriptionId', b.id, 'cancelRequestedAt', b.cancel_requested_at);
END;
$$;
--> statement-breakpoint

-- What the API needs to cancel at Razorpay for this organization's Owner (read first, cancel there, then mark_cancel).
CREATE FUNCTION public.billing_subscription_cancel_target(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
  v_ids text[] := ARRAY[]::text[];
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF NOT public.has_tenant_role(p_tenant, ARRAY['owner']) THEN RAISE EXCEPTION 'not_found'; END IF;
  FOR r IN SELECT b.razorpay_subscription_id AS rid FROM public.billing_subscriptions b
            WHERE b.tenant_id = p_tenant AND b.abandoned_at IS NULL AND b.razorpay_subscription_id IS NOT NULL
              AND b.status IN ('draft', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused') LOOP
    v_ids := v_ids || r.rid;
  END LOOP;
  RETURN jsonb_build_object('razorpaySubscriptionIds', to_jsonb(v_ids));
END;
$$;
--> statement-breakpoint

-- Subscriptions whose last news is old enough that a webhook may have been missed: the API asks Razorpay and applies the answer. Application only.
CREATE FUNCTION public.billing_subscription_stale(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v jsonb;
BEGIN
  PERFORM public.billing_server_only();
  SELECT coalesce(jsonb_agg(x.razorpay_subscription_id), '[]'::jsonb) INTO v FROM (
    SELECT b.razorpay_subscription_id FROM public.billing_subscriptions b
     WHERE b.abandoned_at IS NULL AND b.razorpay_subscription_id IS NOT NULL
       AND ((b.status IN ('created', 'authenticated') AND b.updated_at < now() - interval '15 minutes' AND b.created_at > now() - interval '2 days')
         OR (b.status IN ('active', 'pending', 'halted') AND coalesce(b.next_charge_at, b.current_end, b.updated_at) < now() - interval '1 day'
             AND b.updated_at < now() - interval '6 hours'))
     ORDER BY b.updated_at ASC LIMIT least(greatest(coalesce(p_limit, 25), 1), 100)) x;
  RETURN v;
END;
$$;
--> statement-breakpoint

-- Provisioning a paid sign-up that was bought with a subscription ---------------------------------------------------------------------------------
-- Same as 0070, plus: when the purchase hangs from a Razorpay subscription, the tenant is created only once the authorization was verified
-- (the purchase is `paid`), the subscription is linked to the new tenant, the trial (if any) starts, and any charge that already arrived is
-- booked. A one-time-order purchase (made before this migration) provisions exactly as before.
CREATE OR REPLACE FUNCTION public.signup_provision(p_signup uuid, p_store_name text, p_store_slug text, p_public_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  o public.signup_orders%ROWTYPE;
  v_plan public.plans%ROWTYPE;
  st public.billing_settings%ROWTYPE;
  sub public.tenant_subscriptions%ROWTYPE;
  bs public.billing_subscriptions%ROWTYPE;
  v_result jsonb;
  v_tenant uuid;
  v_invoice uuid;
  v_payment uuid;
  v_slug text;
  v_public_id text;
BEGIN
  IF session_user = 'authenticator' THEN RAISE EXCEPTION 'forbidden' USING errcode = '42501'; END IF;
  IF v_uid IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING errcode = '28000'; END IF;

  SELECT * INTO o FROM public.signup_orders WHERE id = p_signup AND user_id = v_uid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;

  IF o.status = 'provisioned' THEN
    SELECT s.slug INTO v_slug FROM public.stores s WHERE s.tenant_id = o.tenant_id ORDER BY s.created_at LIMIT 1;
    SELECT t.public_id INTO v_public_id FROM public.tenants t WHERE t.id = o.tenant_id;
    RETURN jsonb_build_object('tenant_id', o.tenant_id, 'store_slug', v_slug, 'public_id', v_public_id, 'created', false);
  END IF;
  IF o.status <> 'paid' THEN RAISE EXCEPTION 'payment_required'; END IF;

  SELECT * INTO bs FROM public.billing_subscriptions
   WHERE signup_order_id = o.id AND abandoned_at IS NULL AND status IN ('authenticated', 'active', 'pending', 'paused') FOR UPDATE;
  IF NOT FOUND AND o.razorpay_subscription_id IS NOT NULL THEN RAISE EXCEPTION 'payment_required'; END IF;

  v_result := public.provision_tenant_internal(v_uid, p_store_name, p_store_name, p_store_slug, NULL, NULL, NULL, p_public_id);
  v_tenant := (v_result ->> 'tenant_id')::uuid;

  SELECT * INTO v_plan FROM public.plans WHERE id = o.plan_id;

  IF bs.id IS NOT NULL THEN
    UPDATE public.billing_subscriptions SET tenant_id = v_tenant WHERE id = bs.id;
    IF bs.is_trial AND bs.start_at IS NOT NULL AND bs.start_at > now() THEN
      -- Trial: access now, the first regular charge at bs.start_at. A day of leeway keeps a paying customer's access from lapsing in the
      -- gap between the trial's end and Razorpay's charge (UPI AutoPay announces a debit a day ahead); the charge's webhook ends the trial.
      PERFORM public.apply_plan_to_tenant(v_tenant, o.plan_id, o.billing_interval, true);
      UPDATE public.tenant_subscriptions SET status = 'trialing', trial_ends_at = bs.start_at + interval '1 day',
        current_period_start = now(), current_period_end = bs.start_at WHERE tenant_id = v_tenant;
    ELSE
      PERFORM public.apply_plan_to_tenant(v_tenant, o.plan_id, o.billing_interval, false);
    END IF;
    PERFORM public.billing_subscription_book_pending(bs.id);
    SELECT c.invoice_id INTO v_invoice FROM public.billing_subscription_charges c WHERE c.subscription_id = bs.id AND c.invoice_id IS NOT NULL
     ORDER BY c.paid_at LIMIT 1;
  ELSE
    -- One-time purchase (before automatic renewal existed): as in 0070.
    PERFORM public.apply_plan_to_tenant(v_tenant, o.plan_id, o.billing_interval, false);
    SELECT * INTO sub FROM public.tenant_subscriptions WHERE tenant_id = v_tenant;
    IF o.total_minor > 0 THEN
      SELECT * INTO st FROM public.billing_settings;
      INSERT INTO public.billing_invoices
        (number, tenant_id, tenant_name, subscription_id, plan_code, plan_name, billing_interval, description, period_start, period_end,
         currency, subtotal_minor, tax_rate_bps, tax_minor, total_minor, seller, status, paid_at, due_at, created_by)
      VALUES
        (public.billing_next_invoice_number(), v_tenant, btrim(p_store_name), sub.id, v_plan.code, v_plan.name, o.billing_interval,
         v_plan.name || ' plan, ' || o.billing_interval || ' subscription', sub.current_period_start,
         coalesce(sub.current_period_end, sub.current_period_start + CASE WHEN o.billing_interval = 'yearly' THEN interval '1 year' ELSE interval '1 month' END),
         o.currency, o.subtotal_minor, o.tax_rate_bps, o.tax_minor, o.total_minor,
         jsonb_build_object('legalName', st.legal_name, 'address', st.address, 'gstin', st.gstin, 'taxLabel', st.tax_label),
         'paid', o.paid_at, o.paid_at, v_uid)
      RETURNING id INTO v_invoice;
      INSERT INTO public.billing_payments
        (invoice_id, tenant_id, provider, status, amount_minor, currency, razorpay_order_id, razorpay_payment_id, method, captured_at)
      VALUES
        (v_invoice, v_tenant, 'razorpay', 'succeeded', o.total_minor, o.currency, o.razorpay_order_id, o.razorpay_payment_id, o.payment_method, o.paid_at)
      RETURNING id INTO v_payment;
    END IF;
  END IF;

  UPDATE public.signup_orders SET status = 'provisioned', tenant_id = v_tenant, invoice_id = v_invoice, provisioned_at = now() WHERE id = o.id;
  SELECT t.public_id INTO v_public_id FROM public.tenants t WHERE t.id = v_tenant;
  RETURN jsonb_build_object('tenant_id', v_tenant, 'store_slug', v_result ->> 'store_slug', 'public_id', v_public_id, 'created', true);
END;
$$;
--> statement-breakpoint

-- The renewal job: organizations with a live automatic subscription are not sent manual renewal invoices (Razorpay collects), and a
-- cancellation made through the dashboard or at the bank now ends access when the period that was paid for ends. Everything else is as in 0091.
-- (Organizations that never used automatic renewal are untouched: their `cancel_at_period_end` rows behave exactly as before.)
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
  v_ended integer := 0;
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
      AND NOT EXISTS (SELECT 1 FROM public.billing_subscriptions b WHERE b.tenant_id = s.tenant_id AND b.abandoned_at IS NULL
                       AND b.status IN ('authenticated', 'active', 'pending', 'paused'))
  LOOP
    PERFORM public.billing_issue_invoice_internal(r.id, r.current_period_end, NULL);
    v_issued := v_issued + 1;
  END LOOP;

  UPDATE public.billing_invoices i SET status = 'void', voided_at = now(), void_reason = 'Purchase not completed'
   WHERE i.plan_change_plan_id IS NOT NULL AND i.status = 'open' AND i.due_at < now() - interval '1 day';

  WITH moved AS (
    UPDATE public.tenant_subscriptions s SET status = 'expired'
    WHERE s.cancel_at_period_end AND s.status IN ('active', 'trialing', 'past_due')
      AND s.current_period_end IS NOT NULL AND s.current_period_end <= now()
      AND EXISTS (SELECT 1 FROM public.billing_subscriptions b WHERE b.tenant_id = s.tenant_id AND b.abandoned_at IS NULL
                   AND (b.cancel_requested_at IS NOT NULL OR b.status = 'cancelled'))
    RETURNING 1)
  SELECT count(*) INTO v_ended FROM moved;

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

  RETURN jsonb_build_object('invoicesIssued', v_issued, 'markedPastDue', v_past_due, 'expired', v_expired + v_ended);
END;
$$;
--> statement-breakpoint

-- Grants ----------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.billing_server_only() FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_epoch(jsonb, text) FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_quote(uuid, text) FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_summary(uuid) FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_book_charge(uuid) FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_book_pending(uuid) FROM public, anon, authenticated;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_begin(uuid, text, text) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.signup_subscription_begin(uuid) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_plan_attach(uuid, text, bigint, text, text) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_attach(uuid, text, text, text) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_apply_event(text, timestamptz, jsonb, jsonb) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_current(uuid) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_mark_cancel(uuid) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_cancel_target(uuid) FROM public, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.billing_subscription_stale(integer) FROM public, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_begin(uuid, text, text) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.signup_subscription_begin(uuid) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_plan_attach(uuid, text, bigint, text, text) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_attach(uuid, text, text, text) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_apply_event(text, timestamptz, jsonb, jsonb) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_current(uuid) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_mark_cancel(uuid) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_cancel_target(uuid) TO authenticated;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.billing_subscription_stale(integer) TO authenticated;
