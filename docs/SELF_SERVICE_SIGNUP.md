# Self-service sign-up

A visitor can create their own account, buy a plan and create their own store without a Platform Admin. A Platform Admin can still create an organization by hand (`POST /platform/organizations`). Both ways write the records through ONE SQL routine, `provision_tenant_internal` (migration 0070): `platform_provision_tenant` (admin) and `signup_provision` (a customer who has paid) are thin wrappers that only differ in who is allowed to call them.

## The journey

| Step | Call | What happens |
|---|---|---|
| 1 | `POST /auth/register` | Creates a confirmed Supabase user (no e-mail verification), keeps the time the Terms were accepted in the user metadata, and signs the person in with the same HttpOnly cookies as `POST /auth/login`. Creates **no** organization, membership or role. |
| 2 | `POST /signup/checkout` | `signup_prepare`: a published plan (active, not unrestricted) and a billing period. The price and tax are worked out in the database from the plan and `billing_settings`; the browser sends neither. One purchase in progress per person: a different plan replaces the unpaid one. A free plan becomes `paid` straight away. A paid plan with no price for the chosen period is refused (`INTERVAL_UNAVAILABLE`), never given away. For a paid plan the API then creates a **Razorpay subscription** (`signup_subscription_begin`, migration 0093) and answers with `subscription`: the subscription id and the public key id. The same request again returns the same subscription. **Nothing is charged and no organization exists yet.** |
| 3 | Razorpay Checkout | In the browser, opened with `subscription_id`. The customer **authorizes automatic recurring payments** (card, UPI AutoPay or eMandate). The amount is the plan price with GST included, fixed by the Razorpay plan. |
| 4 | `POST /signup/verify-subscription` **or** the signed webhook | The subscription must be the caller's own. Checkout signature (`payment_id\|subscription_id`), then a lookup at Razorpay for the subscription's real status, recorded by `billing_subscription_apply_event`. The purchase becomes `paid` (ready for its store) only when Razorpay shows `authenticated` for a plan with a **trial**, or `active` (the first charge went through) for a plan without one. The browser saying "success" opens nothing: the answer carries `ready`, and the page asks again until Razorpay confirms. The webhook (`subscription.*`) reaches the same function, so a browser that never comes back is still settled. Idempotent. |
| 5 | `POST /signup/store` | `signup_provision`, only for a `paid` purchase of the caller: tenant + Owner membership + store (the store address is made from the name, with a short suffix when taken or reserved), the subscription is linked to the new tenant, and the plan applies. **With a trial** the plan is `trialing` until the first regular charge (see below); **without one** it is `active` and the first charge's paid invoice and payment are recorded. Any charge that arrived before the store existed is booked now. Sending it again returns the same store. |

`GET /signup/status` says which step is next (`none`, `payment_required`, `store_required`, `provisioned`).

A purchase that was already started as a one-time Razorpay **order** before migration 0093 can still be paid and verified the old way (`POST /signup/verify-payment`), so nobody mid-checkout is stranded. New purchases never create orders.

## Free trials

A plan's `trial_days` now applies to sign-up.

1. The first regular charge is scheduled by Razorpay's `start_at` = now + `trial_days`. Razorpay supports a delayed start this way: the customer authorizes once, and only a small refundable verification amount (about ₹5, refunded automatically) is taken before `start_at`. **No plan amount is collected during the trial.**
2. The customer must complete the authorization at sign-up. The store opens when Razorpay shows the subscription as `authenticated`; no invoice or payment exists yet because nothing was charged.
3. The tenant is `trialing` with `current_period_end` = `start_at`. Its `trial_ends_at` is `start_at` **plus one day** of leeway: UPI AutoPay announces a debit a day ahead and Razorpay can charge hours after `start_at`, and without the leeway a paying customer would briefly read as `expired` in that gap. This means access runs up to one day beyond `trial_days`.
4. At `start_at` Razorpay charges the plan amount. The verified `subscription.charged` event books one paid invoice (GST split with the rate saved on the subscription), ends the trial and starts the paid period. If the charge fails, Razorpay retries (T+1, T+2, T+3), the plan shows `past_due`, and when Razorpay gives up (`halted`) a manual invoice is issued so the usual due date and grace period run.
5. Cancelling during the trial (`POST /billing/subscription/cancel`) stops the first charge; the tenant keeps access until the trial period ends.

A person who registers a second account and signs up again gets another trial: there is no check on repeat trials in this version.

## Safety rules

- **Never trust the browser for money.** An order becomes `paid` only inside `signup_apply_payment`, called after the signature and Razorpay's own answer (or the signed webhook). The webhook only marks the order paid; it never creates a tenant, so a replayed event cannot create a second one.
- **Retry.** A failed payment only records why (`last_failure_description`); the order stays open and is paid again on the same Razorpay order.
- **Late or stray money.** A payment that arrives for an order that was replaced, or a second payment for an order that is already paid, is kept and flagged `refund_required`.
- **Tenant isolation.** `signup_orders` has row level security (a person reads only their own rows; billing staff read all). Every `signup_*` function checks `auth.uid()` and refuses the PostgREST role. The created tenant is an ordinary one: all existing tenant RLS and role checks apply.
- **Staff are never customers.** A Platform Admin cannot buy a store (`platform_admin_cannot_be_member`), because a person is platform staff or an organization member, never both.
- **Platform Admin routes** are unchanged and still guarded on the server (`PlatformAdminGuard` and the SQL role checks); `test/signup.e2e-spec.ts` checks that a signed-in customer gets 403 on them.

## Known limits of this version

- No e-mail verification, OTP or password recovery: anyone can register with any address.
- Registering with an address that is already in use answers `EMAIL_TAKEN`, which tells a visitor that the address is registered. Limits: the sign-in rate limit and a throttle apply.
- Trials are not limited per person (see "Free trials").
- Refunds of `refund_required` payments are done by billing staff from the existing billing screens (or the Razorpay dashboard); nothing refunds automatically.
- Tests use a stand-in for Razorpay and Supabase Auth; nothing has been run against the real Razorpay sandbox or the shared Supabase database. Migrations `0070` and `0093` must be applied (`scripts/db-migrate.ts`) before the new routes work. The real recurring cycle (a charge at the end of a trial, a failed charge, a halt) has only been exercised with simulated Razorpay events; it still needs a pass in Razorpay Test Mode (see `PLATFORM_BILLING.md`).
